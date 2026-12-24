# Agent access (MCP server)

Owner runbook for letting AI apps such as Claude or ChatGPT act in the portal for a signed-in partner or administrator.

Agent access is **off** until you complete "Switching it on" below. Deploying the code changes nothing for anyone.

## What it is

- One endpoint inside the portal, `https://partners.ourmu.org/api/mcp`, that speaks the Model Context Protocol (MCP). An AI app connects to it and is offered tools: read my investment accounts, rename an investment, replace the bank instructions, and so on.
- A tool does exactly what the matching screen does. Both call the same code, so the rules, messages and audit events are the same.
- The person signs in to the portal in their browser and approves the app on a consent screen. The app then holds a token for that one account. Sign-in and tokens are handled by Supabase Auth's OAuth server; no new service is used and everything stays on the free plans.
- A partner's app gets the partner tools. An administrator's app gets the partner tools and the administrator tools.
- The tool list is in `src/lib/mcp/tools/*.meta.ts`. `src/lib/mcp/parity.ts` records, for every screen and action of the portal, which tool covers it or why none does; a unit test fails when a new screen or action has no entry.

## Risks you have accepted

These follow from the decision that an agent may do everything its account holder can do.

1. **Prompt injection.** Text the AI app reads (an email, a web page, a document) can talk it into calling a tool the person did not ask for, including tools that change things.
2. **Irreversible mistakes.** An agent can misunderstand and, for example, allocate a deposit or approve an application wrongly. Only the four kinds of action under "Actions that need a code" stop to ask a human.
3. **Weaker two-factor for administrators.** An agent's token is single-factor. An administrator proves two-factor once, with an authenticator code on the consent screen, and that approval counts for `MCP_ADMIN_GRANT_MAX_AGE_DAYS` (30 by default). During that time the app acts as a two-factor administrator without asking again.
4. **Data goes to the AI provider.** Whatever a tool returns (names, amounts, bank details an administrator can see) is sent to the company that runs the AI app, under that company's terms.
5. **An agent's consent is the person's consent.** When an agent accepts an agreement for a partner after the partner supplied the emailed code, the portal records it as the partner's own acceptance.
6. **Anyone can register an app.** Registration is open, so the consent screen is the gate. It leads with the address the app will send the person back to, because an app chooses its own name.

## What limits the damage

- **The token works only at `/api/mcp`.** The database refuses every request that carries an agent token, for every table and for file storage. A stolen token cannot read or change data directly, even before it expires.
- **Every request is checked again:** the token's signature and expiry, that it was issued to an app (a browser session's token is refused), that Supabase Auth still knows the session, that the account is active, and that this session came from a portal-approved OAuth authorization for this MCP endpoint and the current account grant.
- **Rate limits** stop runaway loops (see "Limits").
- **Every call is recorded** with who, which app, which tool and how it ended. Audit events made by an agent are marked "Agent · app name" on Admin → Audit.
- **Two switches and a revoke button** stop everything at once (see "Stopping an agent").
- Tools never return national identity numbers, invitation or sign-in links, one-time codes or keys.

## Switching it on

Do the steps in this order. The database change must be in place before the application is deployed, **even if agent access stays off**. Merging to `main` deploys the application, so apply the migrations before merging.

### 1. Database first

1. In a hosted test project, confirm the migration owner can read `auth.oauth_authorizations`, reference `auth.sessions`, and create triggers on both tables. The session binding relies on Supabase Auth inserting the session and consuming the authorization in the same transaction. It was verified locally with GoTrue v2.199.0. A provider version that does not emit both events in the same transaction cannot open MCP sessions.
2. Run `supabase db push --dry-run`, check that it lists `20261223140000_mcp_server.sql`, `20261223141000_mcp_consent_lookup.sql`, and `20261223142000_mcp_write_consistency.sql`, then run `supabase db push`. Apply them together.
3. The migrations add private tables and server-only functions, and one rule on every table and on file storage that refuses agent tokens. They do not change what the portal does for browsers. Agent access stays off: the database switch starts off.
4. Only then deploy the application. Its ordinary screens already use the new database functions: saving bank instructions on Admin → Settings fails without `20261223142000_mcp_write_consistency.sql`. The application that is live now keeps working after the migrations.

### 2. Supabase Auth settings (dashboard)

Change these in the Supabase dashboard of the production project. Do not use `supabase config push` (see `docs/production-runbook.md`). Menu names may differ slightly; the OAuth server is a beta feature.

1. **Authentication → OAuth Server:** enable the OAuth 2.1 server.
2. On the same page set **Authorization Path** to `/oauth/consent`.
3. On the same page allow **dynamic client registration**. Claude and ChatGPT register themselves this way.
4. **Authentication → URL Configuration:** confirm **Site URL** is `https://partners.ourmu.org`. Supabase sends people to Site URL + Authorization Path, so a wrong Site URL sends them to the wrong consent screen.
5. **Access token (JWT) expiry:** set it to 3600 seconds (one hour). A revoked app is refused at once by the portal whatever the expiry; a short expiry is a second line of defence. This setting also applies to browser sessions, which renew themselves unseen.
6. Check that the lookup behind the consent screen works on the hosted database. In the SQL editor run:

   ```sql
   select public.mcp_authorization_client('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', gen_random_uuid());
   ```

   `{"status": "not_found"}` is the right answer. `{"status": "unavailable"}` means the function cannot read Supabase Auth's OAuth tables on this project; the consent screen will then refuse every request (nothing is approved by mistake). Do not go further until this is resolved. This check has only been run on a local stack so far.

7. Verify the two exchange hooks are installed and that the migration owner can delete revoked sessions.

   ```sql
   select tgrelid::regclass as auth_table, tgname, tgenabled
   from pg_trigger
   where tgname in ('mcp_capture_oauth_session', 'mcp_bind_oauth_session');

   select has_table_privilege(current_user, 'auth.sessions', 'delete') as can_end;
   ```

   Run the preview OAuth flow through authorization, token exchange, a tool call, and revocation. The OAuth request must specify the exact MCP endpoint as its `resource`. If session deletion is unavailable, revocation still invalidates the MCP binding. The audit event then records `sessions_ended: null`.

### 3. Vercel environment variables

| Variable                       | Value                                                  | Meaning                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_ENABLED`                  | `true`                                                 | Anything else, or absent, and `/api/mcp`, its metadata and the consent screen answer "not found".                                                                                                                                                                                        |
| `MCP_ADMIN_GRANT_MAX_AGE_DAYS` | `30` (1 to 365)                                        | How long an administrator's approval of an app counts as two-factor. After that, administrator tools answer `mfa_stale` until the administrator connects the app again.                                                                                                                  |
| `MCP_TRUSTED_REDIRECT_HOSTS`   | `claude.ai,claude.com,chatgpt.com,localhost,127.0.0.1` | Hosts an app may send the person back to. An administrator cannot approve an app from any other host; a partner sees an "unrecognised app" warning. `localhost` and `127.0.0.1` are for desktop apps such as Claude Code; remove them if administrators should only use the hosted apps. |

`NEXT_PUBLIC_APP_URL` must be the public address (`https://partners.ourmu.org`): the endpoint's address and the sign-in pointer are built from it, never from the request. `RESEND_API_KEY` must be set, because confirmation codes are emailed directly. Redeploy after changing variables.

### 4. The administrators' switch

Sign in as an administrator and open **Admin → Settings → Agent access**. Press **Switch agent access on**. Until then the consent screen says agent access is switched off and every token is refused.

### 5. Check

- `https://partners.ourmu.org/.well-known/oauth-protected-resource/api/mcp` returns a small JSON document naming the endpoint and the Supabase project.
- A request to `/api/mcp` without a token is answered 401 with a `WWW-Authenticate` header.
- Connect one app as a partner test account and ask it to list your investment accounts.

## Connecting an app

The person does this themselves, signed in to the portal in the same browser. The menu names below are the AI apps' own and may have moved.

- **Claude (claude.ai, desktop, mobile):** Settings → Connectors → Add custom connector. Enter `https://partners.ourmu.org/api/mcp`. Claude opens the portal's consent screen; read it and press **Approve and connect**.
- **Claude Code:** `claude mcp add --transport http ourmu https://partners.ourmu.org/api/mcp`, then `/mcp` and choose to authenticate. It sends the person back to `localhost`, which must be on the trusted list for an administrator.
- **ChatGPT:** Settings → Connectors (developer mode) → add a connector with the same address. Whether ChatGPT offers tools that change things depends on the ChatGPT plan; this has not been tested.

What the consent screen does:

- If the person is not signed in it sends them to sign in and brings them back.
- It shows where the app will send them afterwards (the host), then the name the app gave itself, and says plainly that the app will be able to do everything they can.
- **Administrators** must already have passed two-factor and must type a fresh authenticator code to approve. They cannot approve an app from a host that is not on the trusted list.
- **Deny** tells the app "no"; nothing is recorded.
- Connecting the same app again while its approval is still in place continues without asking, but only when the app will send the person back to the exact same redirect URL they approved on a trusted host. An app asking to be sent anywhere else is shown the screen again (with the "unrecognised app" warning if the host is not on the trusted list), and an untrusted host is asked about every time.
- Each time someone presses Approve, that app's earlier connections to the same account end. They cannot take on the new approval's two-factor check. Reconnecting without being asked does not end them.

No real AI app has been connected yet: testing so far used a script that plays the app's part (see "Smoke test"). Connect each app to a preview deployment before telling partners about it.

## Actions that need a code

Only these stop and ask the person:

1. replacing the receiving bank instructions (administrator);
2. email contact changes: add, resend verification, remove, make primary, confirm a primary change (anyone);
3. accepting an import (administrator);
4. a partner signing an agreement: reserving an investment, accepting standing terms, and a maturity choice that reinvests.

Everything else runs straight away, including deposit allocation, activation, payouts and application approval.

How it works, for administrators and partners alike:

1. The agent calls the tool. Nothing changes. The portal emails an 8-digit code to the account's primary address, with a summary of exactly what will change (for bank instructions: the current details and the new ones) and a link to review connected apps if the person did not ask for this.
2. The person gives the agent the code. The agent repeats the same call with the code, and the change is made.

Rules:

- A code is valid for 10 minutes, for that one change and that one app. If the arguments differ, or the record changed in the meantime, the code is refused and a new one is needed.
- Asking again for the same change does not send a second email.
- Five wrong attempts use up a code. Five wrong codes in an hour, or ten in a day, lock protected changes for that account until the window passes; an audit event is written. The portal itself is not locked.
- The code is never shown to the agent, stored, logged or put in the audit trail; only a keyed fingerprint is kept.
- Of the tools above, bank instructions and standing terms exist today. The others are being added and are marked pending in `src/lib/mcp/parity.ts`.

## Limits

All in `src/lib/mcp/limits.ts`. They are passed to the database on every call, so changing one needs a code change and a deploy, not a migration.

| Limit                                                   | Value                                                          | Constant                         |
| ------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------- |
| Tool calls per account per hour                         | 300                                                            | `MCP_CALLS_PER_HOUR`             |
| Changes per account per hour (asking for a code counts) | 60                                                             | `MCP_WRITES_PER_HOUR`            |
| The same failing change                                 | refused for 10 minutes after 3 failures in 10 minutes          | `MCP_REPEATED_FAILURE_*`         |
| Repeat of a change with the same `idempotency_key`      | returns the first outcome for 24 hours instead of acting again | `MCP_IDEMPOTENCY_WINDOW_SECONDS` |
| Emails that agent actions send directly                 | 8 a day for all agents, 4 a day per account, 160 in 31 days    | `MCP_DIRECT_EMAILS_*`            |
| Confirmation code emails                                | 6 a day for all agents, 3 a day per account, 120 in 31 days    | `MCP_CODE_EMAILS_*`              |
| Code lifetime and attempts                              | 10 minutes, 5 attempts                                         | `MCP_CONFIRMATION_*`             |
| Wrong codes before a lock                               | 5 an hour, 10 a day                                            | `MCP_CODE_FAILURES_*`            |
| Call log kept for                                       | 90 days                                                        | `MCP_RETENTION_DAYS`             |

The email numbers exist because Resend's free plan allows 100 emails a day and 3,000 a month, shared with sign-in links. The job queue reserves 80 a day; agents may use 8 + 6 = 14 more, which leaves a small margin. A unit test (`tests/unit/mcp-limits.test.ts`) fails if a change pushes the total past the allowance, so raise an agent number only by lowering another. When a budget is used up the agent is told when to try again, and the person can always make the change in the portal.

A refused call tells the agent how long to wait (`retry_after_seconds`). **Admin → Settings → Agent access** shows each connected app's calls and changes in the last hour and marks accounts near a limit. A call refused for bad arguments, or because an administrator's approval is too old, is counted and listed like any other failed call.

Hosting limits: a call may run for 60 seconds, and a request may be 4 MiB.

## Times

Every time in an answer is East Africa Time, such as `2026-12-21T00:00:00+03:00`. `src/lib/mcp/times.ts` converts them in one place for every tool, so handlers return times as stored. Dates without a time are calendar days.

## Stopping an agent

- **A person, for their own account:** Profile → Connected agents → **Disconnect**. The app is refused from its next call and must be approved again to reconnect. An agent can also do this for its own account when asked ("remove your access").
- **An administrator, for anyone:** Admin → Settings → Agent access → **Revoke** next to the app.
- **Everyone at once:** on the same card, type `REVOKE ALL` and press **Revoke all agent access**. Every person must approve their app again.

Revoking takes effect on the next call. It also ends the app's sessions at Supabase Auth for that account, so its tokens can no longer be renewed. If the person later approves the same app again, only tokens issued by the new approval work: tokens issued before revocation and codes held over from the previous approval stay refused. The token also cannot be used against the database directly, before or after.

### Emergency procedure

If an agent is misbehaving, or you suspect a token or an app has been compromised, do these in order. Each step works on its own, so do the first immediately.

1. **Admin → Settings → Agent access → Switch agent access off.** Every agent call is refused from that moment and nothing new can be approved. Approvals are kept, so switching back on restores them.
2. **Revoke all agent access** (type `REVOKE ALL`), if any approval should not survive.
3. **Supabase dashboard → Authentication → OAuth Server: disable it.** No new tokens can be issued or renewed.
4. If the portal itself must stop answering: set `MCP_ENABLED` to `false` in Vercel and redeploy.

Afterwards, **Admin → Settings → Agent access → Recent agent calls** and **Admin → Audit** show what each agent did. Calls are kept for 90 days.

## What is not offered, and why

| Not available to agents                                              | Reason                                                                                                                                        |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Signing in, signing out, test-account sign-in                        | The agent signs in through OAuth; there is no browser session to manage.                                                                      |
| Applying with an invitation link                                     | The applicant has no account yet, so there is nobody for the agent to act as.                                                                 |
| The mailbox link that verifies an email address                      | It proves the person can open that mailbox. The other email-contact actions are offered, with a code.                                         |
| Setting up or changing an authenticator                              | Two-factor must be set up by the person, in the portal.                                                                                       |
| Approving or revoking agent access for others, and the on/off switch | An agent must not be able to widen or restore agent access. An agent can list and remove its own account's connections.                       |
| Newsletter reading statistics from agent reads                       | They measure a visible browser tab. An agent reading a newsletter is not counted.                                                             |
| A code by authenticator app instead of email                         | Checking an authenticator code on the server for an agent broke the administrator's own sign-in in testing, so codes are emailed to everyone. |

`src/lib/mcp/parity.ts` has the full list with a reason per entry.

## Smoke test

`npm run test:mcp-smoke` (script `scripts/test-mcp-smoke.mjs`) plays an AI app from start to finish against a local copy of the portal and a local Supabase stack: discovery, app registration, approval through the real consent screen in a headless browser (an administrator with an authenticator code), then tool calls and every refusal described above, including that the token is refused by the database and file storage directly. It refuses to run against anything but local addresses, and it is not part of CI because it needs the full local stack.

1. Start a throwaway local Supabase stack with this repository's migrations. Another project may hold the default ports; copy `supabase/` to a temporary folder, change `project_id` and the ports in `config.toml`, set `site_url` to the address the portal will run on, and run `supabase start` there. Never point it at the hosted project.
2. Start the portal (`npm run dev`, or `npm run build` and `npm start`) with the usual variables pointing at that stack, plus:

   ```bash
   MCP_ENABLED=true
   MULTIPLE_INVESTMENT_ACCOUNTS_ENABLED=true
   RESEND_API_KEY=re_local_smoke_only
   RESEND_BASE_URL=http://127.0.0.1:3993
   ```

   `RESEND_BASE_URL` makes the portal hand its emails to the test, which listens on that address and reads the confirmation codes there. The portal sends email through Resend's API, so the codes do not appear in the Supabase mail catcher (Mailpit); that only shows Supabase Auth's own emails.

3. In another terminal, with the same variables exported, run `npm run test:mcp-smoke`. Set `MCP_SMOKE_CHROMIUM` to a Chromium executable if `npx playwright install chromium` has not been run for this checkout.

Each run creates three accounts and uses two of the six daily confirmation emails, so the fourth run in a day on the same database fails at the confirmation step. Reset the throwaway stack (`supabase db reset`) to start again.

## When something does not work

| What you see                                                 | Likely cause                                                                                                                                        |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| The app says the server was not found (404)                  | `MCP_ENABLED` is not `true` on that deployment.                                                                                                     |
| The app keeps asking to sign in (401)                        | The portal has no approval for this account and app, it was revoked, or the token is from before the current approval. Connect again and approve.   |
| An OAuth token is refused after a successful connection      | Verify both exchange hooks (step 2.7), the exact resource URL, and the hosted Auth version’s exchange behavior. |
| Every agent call answers 503                                 | Check database availability and the server log for `mcp.auth.grant_lookup_failed`. |
| "Agent access is switched off" (403)                         | The administrators' switch is off.                                                                                                                  |
| Administrator tools answer `mfa_stale`                       | The administrator's approval of the app is older than `MCP_ADMIN_GRANT_MAX_AGE_DAYS`. Connect the app again and approve with an authenticator code. |
| The consent screen says the request expired                  | Requests last 10 minutes. Start the connection again from the AI app.                                                                               |
| The consent screen cannot check the request, for everyone    | The lookup in step 2.6 answers `unavailable`, or the OAuth server is disabled in Supabase.                                                          |
| Supabase sends the person to the wrong address               | Site URL or Authorization Path is wrong in the Supabase dashboard.                                                                                  |
| An administrator cannot approve an app                       | Its return address is not in `MCP_TRUSTED_REDIRECT_HOSTS`.                                                                                          |
| `confirmation_unavailable`                                   | The code email could not be sent, or the day's code emails are used up. Make the change in the portal.                                              |
| `rate_limited`, `email_budget_exhausted`, `repeated_failure` | A limit was reached; the answer says when to retry.                                                                                                 |

## Deploying changes later

- A migration that adds a table with row-level security must also give it the `oauth_client_denied` policy; the database test fails otherwise.
- Database changes for agent access go out before the application that needs them.
- Rolling back: set `MCP_ENABLED=false` (or switch agent access off). The migrations can stay; they do nothing while agent access is off, apart from refusing agent tokens at the database, which is harmless.
