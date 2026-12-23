// End-to-end smoke test of agent access (the MCP server). LOCAL STACKS ONLY.
//
// It plays an AI app from start to finish against a running copy of the
// portal and a local Supabase stack: discovery, client registration, the
// OAuth authorization-code + PKCE flow through the portal's real consent
// screen (headless Chromium), then tool calls with the issued token and every
// refusal the design promises. Nothing is mocked except the email provider:
// the script listens on the address in RESEND_BASE_URL and reads the emailed
// confirmation codes there.
//
// Run (not part of CI; see docs/mcp-server.md, "Smoke test"):
//   1. Start a throwaway local Supabase stack with this repository's
//      migrations (supabase start).
//   2. Start the portal against it with, besides the usual variables:
//        MCP_ENABLED=true  MULTIPLE_INVESTMENT_ACCOUNTS_ENABLED=true
//        RESEND_API_KEY=re_local_smoke_only  RESEND_BASE_URL=http://127.0.0.1:3993
//   3. With the same variables exported: npm run test:mcp-smoke
//
// The run creates three accounts and uses two of the six confirmation emails
// agents may send in a day, so the fourth run on one database in a day fails
// at the confirmation step until the stack is reset (supabase db reset).

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";

import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { chromium } from "@playwright/test";

// ---------------------------------------------------------------------------
// Configuration: the same variables the portal itself was started with.
// ---------------------------------------------------------------------------

function need(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Set ${name} (the value the portal was started with).`);
    process.exit(2);
  }
  return value;
}

const APP = need("NEXT_PUBLIC_APP_URL").replace(/\/$/, "");
const SUPABASE = need("NEXT_PUBLIC_SUPABASE_URL").replace(/\/$/, "");
const PUBLISHABLE_KEY = need("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
const SERVICE_KEY = need("SUPABASE_SERVICE_ROLE_KEY");
const MAIL = new URL(need("RESEND_BASE_URL"));
const CALLBACK_PORT = Number(process.env.MCP_SMOKE_CALLBACK_PORT ?? 3994);
const REDIRECT = `http://127.0.0.1:${CALLBACK_PORT}/callback`;
// A second address the app registers, on a host nobody approved. Nothing
// listens there: the test only checks that no code is ever sent to it.
const OTHER_REDIRECT = "https://unlisted.example.test/callback";
const otherRedirectOrigin = new URL(OTHER_REDIRECT).origin;
const MCP = `${APP}/api/mcp`;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
for (const [name, url] of [
  ["NEXT_PUBLIC_APP_URL", APP],
  ["NEXT_PUBLIC_SUPABASE_URL", SUPABASE],
  ["RESEND_BASE_URL", MAIL.href],
]) {
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) {
    console.error(
      `Refusing to run: ${name} is not a local address. This test creates accounts and changes settings.`,
    );
    process.exit(2);
  }
}

/** The hourly write limit, read from the source so the test follows a retune. */
const WRITES_PER_HOUR = Number(
  /MCP_WRITES_PER_HOUR = (\d+)/.exec(
    fs.readFileSync(
      new URL("../src/lib/mcp/limits.ts", import.meta.url),
      "utf8",
    ),
  )?.[1],
);

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  const note = detail
    ? `  [${String(detail).replace(/\s+/g, " ").slice(0, 300)}]`
    : "";
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note}`);
  return Boolean(ok);
}
function section(title) {
  console.log(`\n== ${title}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Stand-ins: the email provider and the AI app's callback address
// ---------------------------------------------------------------------------

/** Every email the portal sent through the provider API during the run. */
const mailbox = [];
const mailServer = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (request.method === "POST" && request.url === "/emails") {
      try {
        mailbox.push(JSON.parse(body));
      } catch {
        /* not a message */
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: crypto.randomUUID() }));
      return;
    }
    response.writeHead(404).end();
  });
});

const callbacks = [];
const callbackServer = http.createServer((request, response) => {
  callbacks.push(new URL(request.url, REDIRECT));
  response.end("The app received the answer. You can close this window.");
});

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
}

async function waitFor(read, what, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(100);
  }
}

/** The confirmation code in the newest email to this address, after `from`. */
function emailedCode(to, from = 0) {
  const message = mailbox
    .slice(from)
    .reverse()
    .find((mail) => [mail.to].flat().includes(to));
  const code = /Code: (\d{8})/.exec(message?.text ?? "")?.[1];
  return code ? { code, message } : null;
}

// ---------------------------------------------------------------------------
// Supabase helpers
// ---------------------------------------------------------------------------

const quiet = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
};
const service = createClient(SUPABASE, SERVICE_KEY, quiet);

function memoryStorage() {
  const items = new Map();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

const stamp = Date.now();
async function seedPerson(role, label) {
  const email = `mcp-smoke-${label}-${stamp}@example.com`;
  const { data, error } = await service.auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error) throw new Error(`create user: ${error.message}`);
  const { error: profileError } = await service.from("profiles").insert({
    id: data.user.id,
    legal_name: `Smoke ${label}`,
    email,
    role,
    access_status: "active",
  });
  if (profileError) throw new Error(`create profile: ${profileError.message}`);
  return { id: data.user.id, email, label };
}

/** An ordinary portal session (what a browser holds), minted with the service role. */
async function portalSession(email) {
  const client = createClient(SUPABASE, PUBLISHABLE_KEY, {
    auth: { ...quiet.auth, persistSession: true, storage: memoryStorage() },
  });
  const link = await service.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  if (link.error) throw new Error(`sign-in link: ${link.error.message}`);
  const verified = await client.auth.verifyOtp({
    type: "magiclink",
    token_hash: link.data.properties.hashed_token,
  });
  if (verified.error) throw new Error(`sign in: ${verified.error.message}`);
  return client;
}

/** The session as the portal's own cookies, for the headless browser. */
async function sessionCookies(client) {
  const { data } = await client.auth.getSession();
  const jar = new Map();
  const server = createServerClient(SUPABASE, PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (list) => list.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
  const { error } = await server.auth.setSession({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
  });
  if (error) throw new Error(`cookies: ${error.message}`);
  return [...jar]
    .filter(([, value]) => value)
    .map(([name, value]) => ({
      name,
      value,
      domain: new URL(APP).hostname,
      path: "/",
      httpOnly: false,
      secure: false,
      sameSite: "Lax",
    }));
}

// Authenticator codes (RFC 6238: HMAC-SHA1, 30 seconds, 6 digits).
function base32(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}
const totpStep = () => Math.floor(Date.now() / 30_000);
function totp(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto
    .createHmac("sha1", base32(secret))
    .update(counter)
    .digest();
  const offset = mac[mac.length - 1] & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, "0");
}
/** A code from a time step later than `afterStep`: each step's code works once. */
async function freshTotp(secret, afterStep) {
  while (totpStep() <= afterStep || Date.now() % 30_000 > 26_000)
    await sleep(500);
  const step = totpStep();
  return { code: totp(secret, step), step };
}

// ---------------------------------------------------------------------------
// The AI app's side: OAuth and MCP over plain HTTP
// ---------------------------------------------------------------------------

let oauth; // the authorization server's metadata, discovered below

async function registerClient(name) {
  const response = await fetch(oauth.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: PUBLISHABLE_KEY },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT, OTHER_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const json = await response.json();
  if (!json.client_id) throw new Error(`registration: ${JSON.stringify(json)}`);
  return json.client_id;
}

async function startAuthorization(
  clientId,
  redirectUri = REDIRECT,
  resource = MCP,
) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const state = crypto.randomBytes(8).toString("hex");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: crypto
      .createHash("sha256")
      .update(verifier)
      .digest("base64url"),
    code_challenge_method: "S256",
    state,
    resource,
  });
  const response = await fetch(`${oauth.authorization_endpoint}?${query}`, {
    headers: { apikey: PUBLISHABLE_KEY },
    redirect: "manual",
  });
  const location = response.headers.get("location");
  if (!location)
    throw new Error(`authorize: ${response.status} ${await response.text()}`);
  return { location, verifier, state };
}

async function exchangeCode(clientId, code, verifier) {
  const response = await fetch(oauth.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      apikey: PUBLISHABLE_KEY,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: MCP,
    }),
  });
  return response.json();
}

async function refreshTokens(clientId, refreshToken) {
  const response = await fetch(oauth.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      apikey: PUBLISHABLE_KEY,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });
  return { status: response.status, json: await response.json() };
}

const LEGACY = "2025-06-18";
const MODERN = "2026-07-28";
let rpcId = 0;

async function post(token, body, headers = {}) {
  const response = await fetch(MCP, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "mcp-smoke/1",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const line = /^data: (.*)$/m.exec(text)?.[1];
    try {
      json = line ? JSON.parse(line) : undefined;
    } catch {
      /* not JSON */
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** One request of the 2025-era protocol, which today's clients still speak. */
function rpc(token, method, params) {
  return post(
    token,
    { jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) },
    method === "initialize" ? {} : { "mcp-protocol-version": LEGACY },
  );
}

/** A tool call; returns the portal's own answer ({ status, ... }). */
async function callTool(token, name, args = {}) {
  const response = await rpc(token, "tools/call", { name, arguments: args });
  return {
    http: response.status,
    headers: response.headers,
    rpcError: response.json?.error,
    answer: response.json?.result?.structuredContent ?? {},
    text: response.text,
  };
}

/** One request of the current, stateless protocol (2026-07-28). */
function modern(token, method, params = {}, toolName) {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "mcp-smoke", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  return post(
    token,
    { jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: meta } },
    {
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      ...(toolName ? { "mcp-name": toolName } : {}),
    },
  );
}

// ---------------------------------------------------------------------------
// The person's side: the consent screen in a real browser
// ---------------------------------------------------------------------------

/** Open a portal page and wait until its content has replaced the loading state. */
async function visit(page, url) {
  const response = await page.goto(url).catch(() => null);
  await page.waitForLoadState("networkidle").catch(() => {});
  for (let i = 0; i < 100; i++) {
    if (!page.url().startsWith(APP)) break;
    const text = await page
      .locator("main")
      .first()
      .innerText({ timeout: 400 })
      .catch(() => "");
    if (text && !/^Loading, please wait\.?$/.test(text.trim())) break;
    await sleep(150);
  }
  return response;
}

/**
 * Connect an app to one person's account the way a person does it: the app
 * sends them to the portal, they read the consent screen and press Approve
 * (an administrator also types an authenticator code).
 */
async function connect(
  browser,
  person,
  clientId,
  { session, totpSecret, afterStep } = {},
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const client = session ?? (await portalSession(person.email));
  await context.addCookies(await sessionCookies(client));

  const request = await startAuthorization(clientId);
  const seen = callbacks.length;
  await visit(page, request.location);
  const screen = await page
    .locator("main")
    .innerText()
    .catch(() => "");
  let step = afterStep;
  if (totpSecret) {
    const fresh = await freshTotp(totpSecret, afterStep);
    step = fresh.step;
    await page.locator("input[name=code]").fill(fresh.code);
  }
  await page.getByRole("button", { name: "Approve and connect" }).click();
  const callback = await waitFor(
    () => callbacks[seen],
    `${person.label}'s approval to reach the app`,
  );
  await context.close();
  const code = callback.searchParams.get("code");
  if (!code || callback.searchParams.get("state") !== request.state) {
    throw new Error(
      `${person.label}: authorization callback has no code or the state did not match`,
    );
  }
  const tokens = await exchangeCode(clientId, code, request.verifier);
  if (!tokens.access_token) {
    throw new Error(`${person.label}: token exchange returned no access token`);
  }
  return {
    token: tokens.access_token,
    refreshToken: tokens.refresh_token,
    screen,
    consentPath: new URL(page.url() || request.location).pathname,
    step,
    client,
  };
}

/**
 * Send a signed-in person to the consent screen for a new authorization
 * request and press nothing. Returns what they saw and where the browser
 * tried to go, so the test can tell a silent continue from a question.
 */
async function openConsent(
  browser,
  person,
  clientId,
  redirectUri,
  resource = MCP,
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.addCookies(
    await sessionCookies(await portalSession(person.email)),
  );
  const visited = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest()) visited.push(request.url());
  });
  const request = await startAuthorization(clientId, redirectUri, resource);
  const seen = callbacks.length;
  await visit(page, request.location);
  await sleep(500);
  const screen = await page
    .locator("main")
    .innerText()
    .catch(() => "");
  await context.close();
  return {
    screen,
    visited,
    callback: callbacks[seen] ?? null,
    verifier: request.verifier,
  };
}

function claimsOf(token) {
  return JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
  );
}

async function setAgentAccess(adminId, enabled) {
  const { error } = await service.rpc("mcp_set_settings", {
    p_admin_id: adminId,
    p_admin_aal2: true,
    p_enabled: enabled,
    p_request_id: crypto.randomUUID(),
  });
  if (error) throw new Error(`agent access switch: ${error.message}`);
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

let browser;
try {
  await listen(mailServer, Number(MAIL.port), MAIL.hostname);
  await listen(callbackServer, CALLBACK_PORT, "127.0.0.1");
  // Uses the Chromium that `npx playwright install chromium` provides, or the
  // one named in MCP_SMOKE_CHROMIUM.
  browser = await chromium.launch(
    process.env.MCP_SMOKE_CHROMIUM
      ? { executablePath: process.env.MCP_SMOKE_CHROMIUM }
      : {},
  );

  section("Discovery, as an AI app that knows only the server address");
  const anonymous = await rpc(null, "initialize", {
    protocolVersion: LEGACY,
    capabilities: {},
    clientInfo: { name: "mcp-smoke", version: "1" },
  });
  const challenge = anonymous.headers.get("www-authenticate") ?? "";
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  if (anonymous.status === 404) {
    throw new Error("The portal answered 404: start it with MCP_ENABLED=true.");
  }
  check(
    "no token: 401 with a WWW-Authenticate pointer to the resource metadata",
    anonymous.status === 401 && Boolean(metadataUrl),
    `${anonymous.status} ${challenge}`,
  );
  const metadata = await (await fetch(metadataUrl)).json();
  check(
    "resource metadata names this endpoint and the Supabase authorization server",
    metadata.resource === MCP &&
      metadata.authorization_servers?.[0] === `${SUPABASE}/auth/v1`,
    JSON.stringify(metadata),
  );
  oauth = await (
    await fetch(
      `${metadata.authorization_servers[0]}/.well-known/oauth-authorization-server`,
    )
  ).json();
  check(
    "authorization server offers registration, authorization and token endpoints",
    oauth.registration_endpoint &&
      oauth.authorization_endpoint &&
      oauth.token_endpoint,
  );

  section("Accounts and the agent access switch");
  const admin = await seedPerson("admin", "admin");
  const partner = await seedPerson("investor", "partner");
  const busyPartner = await seedPerson("investor", "busy-partner");
  const adminSession = await portalSession(admin.email);
  const enrolment = await adminSession.auth.mfa.enroll({ factorType: "totp" });
  if (enrolment.error) throw new Error(`enrol: ${enrolment.error.message}`);
  const totpSecret = enrolment.data.totp.secret;
  let step = (await freshTotp(totpSecret, totpStep() - 1)).step;
  {
    const challenged = await adminSession.auth.mfa.challenge({
      factorId: enrolment.data.id,
    });
    const verified = await adminSession.auth.mfa.verify({
      factorId: enrolment.data.id,
      challengeId: challenged.data.id,
      code: totp(totpSecret, step),
    });
    if (verified.error)
      throw new Error(`two-factor: ${verified.error.message}`);
  }
  await setAgentAccess(admin.id, true);
  check(
    "seeded an administrator with an authenticator, and two partners",
    true,
  );

  section("Registration and approval through the portal's consent screen");
  const clientId = await registerClient("Smoke Test Agent");
  check("dynamic client registration", Boolean(clientId), clientId);

  const partnerLink = await connect(browser, partner, clientId);
  check(
    "partner approved on the consent screen and the app received a token",
    Boolean(partnerLink.token) &&
      partnerLink.screen.includes("127.0.0.1") &&
      partnerLink.screen.includes("Smoke Test Agent"),
    partnerLink.screen,
  );
  const partnerClaims = claimsOf(partnerLink.token);
  check(
    "the token is an OAuth token for this client",
    partnerClaims.client_id === clientId && partnerClaims.sub === partner.id,
    `client_id ${partnerClaims.client_id}, aal ${partnerClaims.aal}`,
  );
  const adminLink = await connect(browser, admin, clientId, {
    session: adminSession,
    totpSecret,
    afterStep: step,
  });
  step = adminLink.step;
  check(
    "administrator approved with an authenticator code and the app received a token",
    Boolean(adminLink.token),
  );
  const partnerToken = partnerLink.token;
  const adminToken = adminLink.token;

  section("Tool lists per role");
  const initialized = await rpc(partnerToken, "initialize", {
    protocolVersion: LEGACY,
    capabilities: {},
    clientInfo: { name: "mcp-smoke", version: "1" },
  });
  check(
    "initialize with the token",
    initialized.status === 200 && Boolean(initialized.json?.result?.serverInfo),
    `${initialized.status} ${JSON.stringify(initialized.json?.result?.serverInfo)}`,
  );
  const partnerTools =
    (await rpc(partnerToken, "tools/list")).json?.result?.tools ?? [];
  const adminTools =
    (await rpc(adminToken, "tools/list")).json?.result?.tools ?? [];
  check(
    "partner sees partner tools only",
    partnerTools.length > 0 &&
      partnerTools.every((tool) => tool.name.startsWith("partner_")),
    `${partnerTools.length} tools`,
  );
  check(
    "administrator sees the partner tools and the administrator tools",
    adminTools.length > partnerTools.length &&
      adminTools.some((tool) => tool.name.startsWith("admin_")) &&
      partnerTools.every((tool) =>
        adminTools.some((other) => other.name === tool.name),
      ),
    `${adminTools.length} tools`,
  );
  const hidden = await callTool(partnerToken, "admin_settings_get");
  check(
    "partner calling an administrator tool gets nothing",
    Boolean(hidden.rpcError) || hidden.answer.status === "error",
    hidden.text,
  );
  const discovered = await modern(partnerToken, "server/discover");
  const modernList = await modern(partnerToken, "tools/list");
  check(
    "current protocol (2026-07-28): discover and tools/list answer as JSON",
    discovered.status === 200 &&
      discovered.json?.result?.supportedVersions?.includes(MODERN) &&
      modernList.json?.result?.tools?.length === partnerTools.length,
    `${discovered.status} ${JSON.stringify(discovered.json?.result?.supportedVersions)}`,
  );

  section("A read tool");
  const accounts = await callTool(
    partnerToken,
    "partner_list_investment_accounts",
  );
  const mainAccount = accounts.answer.data?.accounts?.[0];
  check(
    "partner_list_investment_accounts returns the caller's Main Account",
    accounts.answer.status === "ok" &&
      accounts.answer.data.accounts.length === 1 &&
      mainAccount?.name === "Main Account",
    accounts.text,
  );
  const modernRead = await modern(
    partnerToken,
    "tools/call",
    { name: "partner_list_investment_accounts", arguments: {} },
    "partner_list_investment_accounts",
  );
  check(
    "the same read over the current protocol",
    modernRead.json?.result?.structuredContent?.status === "ok",
    modernRead.text,
  );
  const settingsBefore = await callTool(adminToken, "admin_settings_get");
  check(
    "admin_settings_get answers the administrator",
    settingsBefore.answer.status === "ok",
    settingsBefore.text,
  );

  section("A write tool, and idempotent replay");
  const open = {
    accountId: "",
    name: `Smoke savings ${stamp}`,
    archive: false,
    idempotency_key: `smoke-open-${stamp}`,
  };
  const opened = await callTool(
    partnerToken,
    "partner_save_investment_account",
    open,
  );
  check(
    "partner_save_investment_account opens an account",
    opened.answer.status === "ok" && Boolean(opened.answer.data?.accountId),
    opened.text,
  );
  const again = await callTool(
    partnerToken,
    "partner_save_investment_account",
    open,
  );
  check(
    "the same idempotency_key and arguments replay the first outcome",
    again.answer.status === "ok" &&
      again.answer.replayed === true &&
      again.answer.data?.accountId === opened.answer.data?.accountId,
    again.text,
  );
  const afterReplay = await callTool(
    partnerToken,
    "partner_list_investment_accounts",
  );
  check(
    "the replay did not open a second account",
    afterReplay.answer.data?.accounts?.length === 2,
    `${afterReplay.answer.data?.accounts?.length} accounts`,
  );
  const conflict = await callTool(
    partnerToken,
    "partner_save_investment_account",
    {
      ...open,
      name: `Another name ${stamp}`,
    },
  );
  check(
    "the same idempotency_key with different arguments is refused",
    conflict.answer.code === "idempotency_conflict",
    conflict.text,
  );
  const invalid = await callTool(
    partnerToken,
    "partner_save_investment_account",
    {
      accountId: "not-an-id",
      name: "",
      archive: false,
    },
  );
  check(
    "invalid arguments come back as invalid_input with the fields named",
    invalid.answer.code === "invalid_input" &&
      Boolean(invalid.answer.field_errors),
    invalid.text,
  );

  section("A critical tool: emailed code, then the change");
  const bank = {
    bankName: "Smoke Bank",
    accountName: "OURMU Smoke Test",
    accountNumber: `00${stamp}`,
    instructions: "Quote your partner name as the reference.",
  };
  let mailSeen = mailbox.length;
  const asked = await callTool(adminToken, "admin_bank_instructions_set", bank);
  if (asked.answer.code === "confirmation_unavailable") {
    throw new Error(
      `No confirmation code could be emailed (${asked.answer.message}). Was the portal started with RESEND_API_KEY and RESEND_BASE_URL=${MAIL.origin}? If the day's code emails are used up, reset the local database.`,
    );
  }
  check(
    "first call answers confirmation_required with a summary of the change",
    asked.answer.status === "confirmation_required" &&
      asked.answer.method === "email_code" &&
      asked.answer.summary?.includes(bank.accountNumber),
    asked.text,
  );
  const first = await waitFor(
    () => emailedCode(admin.email, mailSeen),
    "the confirmation email",
  ).catch(() => null);
  check(
    "the code was emailed to the administrator with the same summary",
    Boolean(first) &&
      first.message.text.includes(bank.accountNumber) &&
      !first.message.subject.includes(first.code),
    first
      ? `subject "${first.message.subject}"`
      : "no email reached the catcher",
  );
  check(
    "the answer to the agent does not contain the code",
    Boolean(first) && !asked.text.includes(first.code),
  );
  const unchanged = await callTool(adminToken, "admin_settings_get");
  check(
    "nothing changed yet",
    JSON.stringify(unchanged.answer.data?.bank_instructions) ===
      JSON.stringify(settingsBefore.answer.data?.bank_instructions),
  );
  const askedAgain = await callTool(
    adminToken,
    "admin_bank_instructions_set",
    bank,
  );
  await sleep(500);
  check(
    "asking again for the same change reuses the code and sends no second email",
    askedAgain.answer.confirmation_id === asked.answer.confirmation_id &&
      mailbox.length === mailSeen + 1,
    `${mailbox.length - mailSeen} email(s)`,
  );
  const confirmation = { id: asked.answer.confirmation_id, code: first?.code };
  const tampered = await callTool(adminToken, "admin_bank_instructions_set", {
    ...bank,
    accountNumber: "99999999",
    confirmation,
  });
  check(
    "the right code with different arguments is refused",
    tampered.answer.code === "confirmation_input_changed",
    tampered.text,
  );
  const wrongCode = String((Number(first?.code) + 1) % 1e8).padStart(8, "0");
  const wrong = await callTool(adminToken, "admin_bank_instructions_set", {
    ...bank,
    confirmation: { id: confirmation.id, code: wrongCode },
  });
  check(
    "a wrong code is refused and changes nothing",
    wrong.answer.code === "confirmation_invalid",
    wrong.text,
  );
  const confirmed = await callTool(adminToken, "admin_bank_instructions_set", {
    ...bank,
    confirmation,
  });
  check(
    "second call with the emailed code makes the change",
    confirmed.answer.status === "ok",
    confirmed.text,
  );
  const settingsAfter = await callTool(adminToken, "admin_settings_get");
  check(
    "the new bank instructions are active",
    settingsAfter.answer.data?.bank_instructions?.account_number ===
      bank.accountNumber,
    JSON.stringify(settingsAfter.answer.data?.bank_instructions),
  );
  const reused = await callTool(adminToken, "admin_bank_instructions_set", {
    ...bank,
    confirmation,
  });
  check(
    "the same code cannot be used twice",
    reused.answer.status === "error" &&
      reused.answer.code?.startsWith("confirmation_"),
    reused.text,
  );

  section("The trail");
  const { data: auditRows } = await service
    .from("audit_events")
    .select("action, request_id, metadata")
    .eq("actor_id", admin.id)
    .eq("action", "bank_instructions.activated");
  check(
    "the audit event is marked as made by an agent, with the client",
    auditRows?.length === 1 &&
      auditRows[0].metadata.channel === "mcp" &&
      auditRows[0].metadata.client_id === clientId,
    JSON.stringify(auditRows?.[0]?.metadata),
  );
  const { data: calls } = await service.rpc("mcp_recent_calls", {
    p_user_id: admin.id,
    p_limit: 50,
  });
  const outcomes = (calls ?? [])
    .filter((call) => call.tool === "admin_bank_instructions_set")
    .map((call) => call.outcome);
  check(
    "the call log has every step of the critical tool",
    outcomes.filter((outcome) => outcome === "confirmation_required").length ===
      2 &&
      outcomes.filter((outcome) => outcome === "confirmation_rejected")
        .length === 3 &&
      outcomes.filter((outcome) => outcome === "ok").length === 1,
    outcomes.join(", "),
  );
  check(
    "the call that made the change links to the audit event by request id",
    (calls ?? []).some(
      (call) =>
        call.outcome === "ok" &&
        [call.request_id, ...(call.linked_request_ids ?? [])].includes(
          auditRows?.[0]?.request_id,
        ),
    ),
  );
  check(
    "no code appears anywhere in the call log",
    Boolean(first) && !JSON.stringify(calls).includes(first.code),
  );

  section("The OAuth token is useless outside /api/mcp (design 9.1)");
  const rest = (token, path, init = {}) =>
    fetch(`${SUPABASE}${path}`, {
      ...init,
      headers: {
        apikey: PUBLISHABLE_KEY,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });
  const partnerSessionToken = (await partnerLink.client.auth.getSession()).data
    .session.access_token;
  const ownRow = await (
    await rest(partnerSessionToken, "/rest/v1/profiles?select=id")
  ).json();
  const viaOauth = await rest(partnerToken, "/rest/v1/profiles?select=id");
  const viaOauthRows = await viaOauth.json();
  check(
    "PostgREST: a browser session reads its own profile, the OAuth token reads nothing",
    ownRow.length === 1 &&
      Array.isArray(viaOauthRows) &&
      viaOauthRows.length === 0,
  );
  const accountRows = await (
    await rest(partnerToken, "/rest/v1/investment_accounts?select=id")
  ).json();
  const adminRows = await (
    await rest(adminToken, "/rest/v1/profiles?select=id")
  ).json();
  check(
    "PostgREST: no rows for the partner's or the administrator's OAuth token",
    Array.isArray(accountRows) &&
      accountRows.length === 0 &&
      Array.isArray(adminRows) &&
      adminRows.length === 0,
  );
  const patched = await rest(
    partnerToken,
    `/rest/v1/profiles?id=eq.${partner.id}`,
    {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ legal_name: "Changed by a token" }),
    },
  );
  const patchedBody = await patched.text();
  const { data: stillNamed } = await service
    .from("profiles")
    .select("legal_name")
    .eq("id", partner.id)
    .single();
  // No browser token may write tables directly (the portal writes on the
  // server), so this has no positive control: it only shows nothing slipped.
  check(
    "PostgREST: a write with the OAuth token changes nothing",
    patched.status >= 400 || patchedBody === "[]"
      ? stillNamed.legal_name === "Smoke partner"
      : false,
  );
  const pdfPath = `smoke/${stamp}.pdf`;
  const uploaded = await service.storage
    .from("agreements")
    .upload(pdfPath, Buffer.from("%PDF-1.4\n%%EOF\n"), {
      contentType: "application/pdf",
    });
  if (uploaded.error)
    throw new Error(`storage fixture: ${uploaded.error.message}`);
  const adminSessionToken = (await adminSession.auth.getSession()).data.session
    .access_token;
  const bySession = await rest(
    adminSessionToken,
    `/storage/v1/object/authenticated/agreements/${pdfPath}`,
  );
  const byOauth = await rest(
    adminToken,
    `/storage/v1/object/authenticated/agreements/${pdfPath}`,
  );
  check(
    "Storage: an administrator's browser session can read a file, their OAuth token cannot",
    bySession.status === 200 && byOauth.status >= 400,
  );
  const upload = await rest(
    partnerToken,
    `/storage/v1/object/deposit-slips/${partner.id}/${crypto.randomUUID()}`,
    {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: Buffer.from("89504e470d0a1a0a", "hex"),
    },
  );
  check(
    "Storage: the OAuth token cannot upload",
    upload.status >= 400,
  );
  await service.storage.from("agreements").remove([pdfPath]);

  section("Refusals at the door");
  const cookieJwt = await rpc(partnerSessionToken, "tools/list");
  check(
    "a browser session's token (no client_id) is refused with 401",
    cookieJwt.status === 401 &&
      (cookieJwt.headers.get("www-authenticate") ?? "").includes(
        "invalid_token",
      ),
    `${cookieJwt.status} ${cookieJwt.headers.get("www-authenticate")}`,
  );
  const forged = await rpc(`${partnerToken.slice(0, -6)}AAAAAA`, "tools/list");
  check(
    "a token with a broken signature is refused with 401",
    forged.status === 401,
  );
  const batch = await post(partnerToken, [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "partner_list_investment_accounts", arguments: {} },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "partner_list_investment_accounts", arguments: {} },
    },
  ]);
  check(
    "two tool calls in one batch are refused",
    batch.status === 400,
    batch.text,
  );

  section("Wrong codes lock protected changes");
  const second = { ...bank, accountNumber: `11${stamp}` };
  mailSeen = mailbox.length;
  const askedSecond = await callTool(
    adminToken,
    "admin_bank_instructions_set",
    second,
  );
  const secondMail = await waitFor(
    () => emailedCode(admin.email, mailSeen),
    "the second confirmation email",
  ).catch(() => null);
  check(
    "a different change gets its own code",
    askedSecond.answer.status === "confirmation_required" &&
      Boolean(secondMail),
    askedSecond.text,
  );
  const guesses = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const guess = await callTool(adminToken, "admin_bank_instructions_set", {
      ...second,
      confirmation: {
        id: askedSecond.answer.confirmation_id,
        code: String((Number(secondMail?.code) + 1 + attempt) % 1e8).padStart(
          8,
          "0",
        ),
      },
    });
    guesses.push(guess.answer.code);
    if (guess.answer.code === "confirmation_locked") break;
  }
  check(
    "repeated wrong codes end in confirmation_locked",
    guesses.at(-1) === "confirmation_locked" &&
      guesses.slice(0, -1).every((code) => code === "confirmation_invalid"),
    guesses.join(", "),
  );
  const tooLate = await callTool(adminToken, "admin_bank_instructions_set", {
    ...second,
    confirmation: {
      id: askedSecond.answer.confirmation_id,
      code: secondMail?.code,
    },
  });
  check(
    "once locked, even the right code is refused",
    tooLate.answer.status === "error" &&
      tooLate.answer.code?.startsWith("confirmation_"),
    tooLate.text,
  );
  mailSeen = mailbox.length;
  const lockedOut = await callTool(adminToken, "admin_bank_instructions_set", {
    ...bank,
    accountNumber: `22${stamp}`,
  });
  await sleep(500);
  check(
    "while locked no new code is issued, and the answer says when to retry",
    lockedOut.answer.code === "confirmation_locked" &&
      lockedOut.answer.retry_after_seconds > 0 &&
      mailbox.length === mailSeen,
    lockedOut.text,
  );
  const settingsLocked = await callTool(adminToken, "admin_settings_get");
  check(
    "the bank instructions are still the confirmed ones",
    settingsLocked.answer.data?.bank_instructions?.account_number ===
      bank.accountNumber,
  );

  section(`Rate limit: ${WRITES_PER_HOUR} changes an hour per account`);
  const busyLink = await connect(browser, busyPartner, clientId);
  let accepted = 0;
  let limited = null;
  for (let i = 0; i < WRITES_PER_HOUR + 5 && !limited; i++) {
    // A different investment each time, so each is its own (failing) write.
    const write = await callTool(busyLink.token, "partner_rename_investment", {
      investmentId: crypto.randomUUID(),
      alias: "Smoke",
    });
    if (write.answer.code === "rate_limited") limited = write;
    else accepted++;
  }
  check(
    `the write after the ${WRITES_PER_HOUR}th is refused as rate_limited with retry_after_seconds`,
    accepted === WRITES_PER_HOUR && limited?.answer.retry_after_seconds > 0,
    `${accepted} accepted; ${limited?.text ?? "never limited"}`,
  );
  const stillReads = await callTool(
    busyLink.token,
    "partner_list_investment_accounts",
  );
  check(
    "reads still work for that account, and other accounts are unaffected",
    stillReads.answer.status === "ok" &&
      (await callTool(partnerToken, "partner_list_investment_accounts")).answer
        .status === "ok",
  );

  section("Kill switch");
  await setAgentAccess(admin.id, false);
  const off = await callTool(partnerToken, "partner_list_investment_accounts");
  const offAdmin = await rpc(adminToken, "tools/list");
  check(
    "switched off: every token is refused with 403",
    off.http === 403 && offAdmin.status === 403,
    `${off.http} ${off.text}`,
  );
  await setAgentAccess(admin.id, true);
  const on = await callTool(partnerToken, "partner_list_investment_accounts");
  check(
    "switched on again: the same token works",
    on.answer.status === "ok",
    on.text,
  );

  // Hold an approved code across revocation and reapproval without exchanging it.
  const beforeRevoke = await openConsent(browser, partner, clientId, REDIRECT);
  const pendingCode = beforeRevoke.callback?.searchParams.get("code");
  check("a pending code was issued before revocation", Boolean(pendingCode));
  section("Revoked grant");
  const grants = await callTool(partnerToken, "partner_agent_grants_list");
  check(
    "partner_agent_grants_list shows this agent as the current one",
    grants.answer.data?.agents?.length === 1 &&
      grants.answer.data.agents[0].client_id === clientId &&
      grants.answer.data.agents[0].current === true,
    grants.text,
  );
  const revoked = await callTool(partnerToken, "partner_agent_grant_revoke", {
    clientId,
  });
  check(
    "the partner removes the agent",
    revoked.answer.status === "ok",
    revoked.text,
  );
  const afterRevoke = await callTool(
    partnerToken,
    "partner_list_investment_accounts",
  );
  check(
    "after revocation the same token is refused with 401 and a pointer to sign in again",
    afterRevoke.http === 401 &&
      (afterRevoke.headers.get("www-authenticate") ?? "").includes(
        "resource_metadata=",
      ),
    `${afterRevoke.http} ${afterRevoke.headers.get("www-authenticate")}`,
  );
  const stillUseless = await (
    await rest(partnerToken, "/rest/v1/profiles?select=id")
  ).json();
  check(
    "and it still reads nothing from the database directly",
    Array.isArray(stillUseless) && stillUseless.length === 0,
  );
  const adminStillWorks = await callTool(adminToken, "admin_settings_get");
  check(
    "other accounts' agents are unaffected",
    adminStillWorks.answer.status === "ok",
    adminStillWorks.text,
  );
  const refreshedAfterRevoke = await refreshTokens(
    clientId,
    partnerLink.refreshToken,
  );
  check(
    "revocation ended the app's session at Supabase: its refresh token is refused",
    Boolean(partnerLink.refreshToken) &&
      refreshedAfterRevoke.status >= 400 &&
      !refreshedAfterRevoke.json.access_token,
  );

  section("Approving again after a revocation");
  const reconnected = await connect(browser, partner, clientId);
  check(
    "the consent screen asks again after a revocation, and a new approval gives a new token",
    Boolean(reconnected.token) && reconnected.token !== partnerToken,
  );
  const withNewToken = await callTool(
    reconnected.token,
    "partner_list_investment_accounts",
  );
  check(
    "the new token works",
    withNewToken.answer.status === "ok",
    withNewToken.text,
  );
  const oldTokenAgain = await callTool(
    partnerToken,
    "partner_list_investment_accounts",
  );
  check(
    "the token from before the revocation is still refused after the new approval",
    oldTokenAgain.http === 401,
    `${oldTokenAgain.http} ${oldTokenAgain.text.slice(0, 200)}`,
  );
  if (pendingCode) {
    const lateExchange = await exchangeCode(
      clientId,
      pendingCode,
      beforeRevoke.verifier,
    );
    const lateUse = lateExchange.access_token
      ? await rpc(lateExchange.access_token, "tools/list")
      : null;
    check(
      "a code issued before revocation cannot open a session after reapproval",
      !lateUse || lateUse.status === 401,
    );
  }
  const refreshed = await refreshTokens(clientId, reconnected.refreshToken);
  const withRefreshed = refreshed.json.access_token
    ? await callTool(
        refreshed.json.access_token,
        "partner_list_investment_accounts",
      )
    : null;
  check(
    "a refreshed token of the new approval keeps working",
    withRefreshed?.answer.status === "ok",
  );

  section("Silent consent only for the approved address");
  const sameAddress = await openConsent(browser, partner, clientId, REDIRECT);
  check(
    "a new connection to the approved address continues without a question",
    Boolean(sameAddress.callback?.searchParams.get("code")),
    sameAddress.screen.slice(0, 200),
  );
  const sameCode = sameAddress.callback?.searchParams.get("code");
  if (sameCode) {
    const repeated = await exchangeCode(
      clientId,
      sameCode,
      sameAddress.verifier,
    );
    const repeatedUse = repeated.access_token
      ? await rpc(repeated.access_token, "tools/list")
      : null;
    check(
      "the silently approved authorization opens its own MCP session",
      repeatedUse?.status === 200,
    );
  }
  const wrongResource = await openConsent(
    browser,
    partner,
    clientId,
    REDIRECT,
    `${APP}/elsewhere`,
  );
  check(
    "a different OAuth resource is refused before the app receives a code",
    !wrongResource.callback &&
      !wrongResource.screen.includes("Approve and connect"),
  );
  const otherAddress = await openConsent(
    browser,
    partner,
    clientId,
    OTHER_REDIRECT,
  );
  check(
    "the same app asking for a code at another address gets the consent screen, with the warning, and no code",
    otherAddress.screen.includes("unlisted.example.test") &&
      otherAddress.screen.includes("We do not recognise this app") &&
      otherAddress.visited.every(
        (url) => new URL(url).origin !== otherRedirectOrigin,
      ),
  );
} catch (error) {
  check(`the run stopped: ${error?.message ?? error}`, false, error?.stack);
} finally {
  await browser?.close().catch(() => {});
  mailServer.close();
  callbackServer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(
  `\n${results.length - failed.length} of ${results.length} checks passed${failed.length ? `; failed:\n  - ${failed.map((result) => result.name).join("\n  - ")}` : "."}`,
);
process.exit(failed.length ? 1 : 0);
