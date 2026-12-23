import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireAdmin: vi.fn(),
  requireInvestor: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  audit: vi.fn(),
  requestId: vi.fn(),
  toBytea: (value: Buffer) => `\\x${value.toString("hex")}`,
}));
vi.mock("@/lib/security/crypto", () => ({
  fingerprintRequestValue: (context: string, value: string) =>
    Buffer.from(`${context}:${value}`),
  newInviteToken: () => ({ token: "RAW-INVITE", hash: Buffer.from("invite") }),
  newAccountEmailToken: () => ({
    token: "RAW-EMAIL-TOKEN",
    hash: Buffer.from("email"),
  }),
  encryptNin: vi.fn(),
  encryptPayoutReference: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/mcp/store", () => ({
  listGrants: vi.fn(),
  revokeGrants: vi.fn(),
}));
const env = vi.hoisted(() => ({
  server: {
    NEXT_PUBLIC_APP_URL: "https://portal.example",
    RESEND_API_KEY: "re_test" as string | undefined,
    ALLOW_MANUAL_TEST_LINKS: "false",
  },
}));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<typeof import("@/lib/env")>()),
  getServerEnv: () => env.server,
  getPublicEnv: () => ({
    NEXT_PUBLIC_APP_URL: "https://portal.example",
    NEXT_PUBLIC_SUPABASE_URL: "https://db.example",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "publishable",
  }),
}));

import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";

import {
  approveApplication,
  createInvitation,
  rejectApplication,
} from "@/actions/applications";
import {
  addAccountEmail,
  removeAccountEmail,
  requestAccountClosure,
  resendAccountEmailVerification,
  saveNextOfKin,
} from "@/actions/profile";
import { requireAdmin, requireInvestor } from "@/lib/auth";
import {
  applicationDecisionInput,
  approveApplication as approveApplicationCommand,
  createInvitation as createInvitationCommand,
  invitationIdInput,
  invitationInput,
  reissueInvitation as reissueInvitationCommand,
  revokeInvitation as revokeInvitationCommand,
} from "@/lib/commands/applications";
import {
  accountClosureInput,
  addAccountEmail as addAccountEmailCommand,
  confirmPrimaryEmailChange as confirmPrimaryEmailChangeCommand,
  emailContactIdInput,
  emailContactInput,
  nextOfKinInput,
  primaryEmailConfirmationInput,
  promoteAdditionalEmail as promoteAdditionalEmailCommand,
  removeAccountEmail as removeAccountEmailCommand,
  requestAccountClosure as requestAccountClosureCommand,
  requestPrimaryEmailChange as requestPrimaryEmailChangeCommand,
  saveNextOfKin as saveNextOfKinCommand,
} from "@/lib/commands/profile";
import {
  EFFECT_SIGN_OUT_EVERYWHERE,
  withoutWebOnly,
} from "@/lib/commands/result";
import { audit, requestId } from "@/lib/db";
import { sendTransactionalEmail } from "@/lib/email/send";
import { encodeCursor } from "@/lib/mcp/pagination";
import { onboardingProfileToolMeta } from "@/lib/mcp/tools/onboarding-profile.meta";
import { onboardingProfileTools } from "@/lib/mcp/tools/onboarding-profile";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { invitationSchema, nextOfKinSchema } from "@/lib/validation";

import {
  ADMIN_ID,
  CLIENT_ID,
  filtersOf,
  PARTNER_ID,
  recordingDb,
  testContext,
  type RecordedQuery,
} from "./helpers/mcp-session";

const initial = { ok: false, message: "" };
const UUID = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";
const OTHER_UUID = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a02";
const call = {
  requestId: "call-request",
  tool: "t",
  confirmed: true,
  linkRequestId: vi.fn(),
};

type Answer = Parameters<typeof recordingDb>[0];
type Query = RecordedQuery | { rpc: string; args: unknown };

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

const did = (query: Query, method: string) =>
  "table" in query && query.calls.some((item) => item.method === method);
const on = (query: Query, table: string) =>
  "table" in query && query.table === table;

const authAdmin = {
  createUser: vi.fn(),
  generateLink: vi.fn(),
  updateUserById: vi.fn(),
};

/** A recording database that also has the Auth admin API. */
function database(answer?: Answer) {
  const recorded = recordingDb(answer);
  return {
    ...recorded,
    db: { ...recorded.db, auth: { admin: authAdmin } },
  };
}

function useDb(db: unknown) {
  vi.mocked(createAdminClient).mockReturnValue(
    db as ReturnType<typeof createAdminClient>,
  );
}

const session = {
  getClaims: vi.fn(),
  getAuthenticatorAssuranceLevel: vi.fn(),
  signOut: vi.fn(),
  signInWithOtp: vi.fn(),
};

/** The browser session: issued `ageSeconds` ago, at the given assurance level. */
function useSession(ageSeconds: number, level: "aal1" | "aal2" = "aal1") {
  session.getClaims.mockResolvedValue({
    data: { claims: { iat: Math.floor(Date.now() / 1000) - ageSeconds } },
  });
  session.getAuthenticatorAssuranceLevel.mockResolvedValue({
    data: { currentLevel: level },
  });
  vi.mocked(createClient).mockResolvedValue({
    auth: {
      getClaims: session.getClaims,
      mfa: {
        getAuthenticatorAssuranceLevel: session.getAuthenticatorAssuranceLevel,
      },
      signOut: session.signOut,
      signInWithOtp: session.signInWithOtp,
    },
  } as unknown as Awaited<ReturnType<typeof createClient>>);
}

const application = {
  id: UUID,
  status: "submitted",
  auth_user_id: null,
  legal_name: "Jane Applicant",
  email: "jane@example.com",
  phone: "+256700000001",
  date_of_birth: "1990-02-03",
  address: "Plot 1",
  district: "Kampala",
  country: "Uganda",
};

beforeEach(() => {
  vi.clearAllMocks();
  env.server.RESEND_API_KEY = "re_test";
  env.server.ALLOW_MANUAL_TEST_LINKS = "false";
  vi.mocked(requireAdmin).mockResolvedValue({
    id: "admin-1",
    role: "admin",
  } as Awaited<ReturnType<typeof requireAdmin>>);
  vi.mocked(requireInvestor).mockResolvedValue({
    id: "partner-1",
    role: "investor",
  } as Awaited<ReturnType<typeof requireInvestor>>);
  vi.mocked(requestId).mockReturnValue(
    "request-1" as ReturnType<typeof requestId>,
  );
  authAdmin.createUser.mockResolvedValue({
    data: { user: { id: "user-9" } },
    error: null,
  });
  authAdmin.updateUserById.mockResolvedValue({ data: {}, error: null });
  useSession(30);
});

// ---------------------------------------------------------------------------
// Server Actions that had no test before they became thin wrappers. These pin
// what the forms rely on.
// ---------------------------------------------------------------------------

describe("application actions (web)", () => {
  it("createInvitation emails the link, audits the issue and keeps the link out of the answer", async () => {
    const { db, queries } = database(() => ({
      data: { id: "invitation-1" },
      error: null,
    }));
    useDb(db);
    expect(
      await createInvitation(initial, form({ email: " New@Example.com " })),
    ).toStrictEqual({
      ok: true,
      message: "Invitation sent. The raw token was not stored.",
    });
    expect(queries[0].calls[0].args[0]).toMatchObject({
      invited_email: "new@example.com",
      issued_by: "admin-1",
    });
    expect(sendTransactionalEmail).toHaveBeenCalledExactlyOnceWith({
      to: "new@example.com",
      template: "application_invitation",
      actionUrl: "https://portal.example/apply/RAW-INVITE",
    });
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "admin-1",
      action: "invitation.issued",
      entityType: "application_invitation",
      entityId: "invitation-1",
      requestId: "request-1",
      metadata: { delivery: "email" },
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/applications");
  });

  it("createInvitation shows the link only in manual test mode, to the browser", async () => {
    env.server.RESEND_API_KEY = undefined;
    env.server.ALLOW_MANUAL_TEST_LINKS = "true";
    useDb(database(() => ({ data: { id: "invitation-1" }, error: null })).db);
    expect(
      await createInvitation(initial, form({ email: "new@example.com" })),
    ).toStrictEqual({
      ok: true,
      message:
        "Invitation created for controlled testing. The raw token was not stored.",
      sensitiveAction: {
        url: "https://portal.example/apply/RAW-INVITE",
        label: "Open or copy the one-time application link",
      },
    });
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("createInvitation revokes the unused link when the email fails", async () => {
    vi.mocked(sendTransactionalEmail).mockRejectedValueOnce(new Error("x"));
    const { db, queries } = database(() => ({
      data: { id: "invitation-1" },
      error: null,
    }));
    useDb(db);
    expect(
      await createInvitation(initial, form({ email: "new@example.com" })),
    ).toStrictEqual({
      ok: false,
      message:
        "Email delivery failed. The unused link was revoked; reissue when email is configured.",
    });
    expect(queries[1].calls[0].method).toBe("update");
    expect(filtersOf(queries[1])).toStrictEqual([["eq", "id", "invitation-1"]]);
    expect(audit).not.toHaveBeenCalled();
  });

  it("approveApplication asks for the reference before touching the database", async () => {
    expect(
      await approveApplication(
        initial,
        form({ applicationId: UUID, verificationReference: "  " }),
      ),
    ).toStrictEqual({
      ok: false,
      message: "A non-sensitive KYC verification reference is required.",
    });
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("approveApplication creates the sign-in and profile, records the review and requests the first link", async () => {
    const { db, queries, rpcs } = database((query) =>
      on(query, "investor_applications")
        ? { data: application }
        : { data: null, error: null },
    );
    useDb(db);
    expect(
      await approveApplication(
        initial,
        form({
          applicationId: UUID,
          verificationReference: " KYC-77 ",
          notes: " Met in person ",
        }),
      ),
    ).toStrictEqual({
      ok: true,
      message: "Application approved and the first magic link requested.",
    });
    expect(createAdminClient).toHaveBeenCalledTimes(1);
    expect(authAdmin.createUser).toHaveBeenCalledExactlyOnceWith({
      email: "jane@example.com",
      email_confirm: true,
    });
    expect(queries[1].table).toBe("profiles");
    expect(queries[1].calls[0].args[0]).toMatchObject({
      id: "user-9",
      role: "investor",
      access_status: "active",
      legal_name: "Jane Applicant",
      email: "jane@example.com",
      kyc_status: "verified",
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "review_partner_application",
        args: {
          p_application_id: UUID,
          p_admin_id: "admin-1",
          p_decision: "approved",
          p_user_id: "user-9",
          p_reference: "KYC-77",
          p_notes: "Met in person",
        },
      },
    ]);
    // The first sign-in email goes through the browser session client.
    expect(session.signInWithOtp).toHaveBeenCalledExactlyOnceWith({
      email: "jane@example.com",
      options: {
        shouldCreateUser: false,
        emailRedirectTo: "https://portal.example/auth/confirm",
      },
    });
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "admin-1",
      action: "application.approved",
      entityType: "investor_application",
      entityId: UUID,
      requestId: "request-1",
      metadata: { user_id: "user-9" },
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/applications");
  });

  it("approveApplication answers kindly for an approved application and refuses other states", async () => {
    useDb(
      database(() => ({ data: { ...application, status: "approved" } })).db,
    );
    const fields = form({ applicationId: UUID, verificationReference: "KYC" });
    expect(await approveApplication(initial, fields)).toStrictEqual({
      ok: true,
      message: "This application is already approved.",
    });
    useDb(
      database(() => ({ data: { ...application, status: "rejected" } })).db,
    );
    expect(await approveApplication(initial, fields)).toStrictEqual({
      ok: false,
      message: "Only submitted applications may be approved.",
    });
    useDb(database().db);
    expect(await approveApplication(initial, fields)).toStrictEqual({
      ok: false,
      message: "Application not found.",
    });
    expect(authAdmin.createUser).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejectApplication records the review and audits it", async () => {
    const { db, rpcs } = database(() => ({ error: null }));
    useDb(db);
    expect(
      await rejectApplication(initial, form({ applicationId: UUID })),
    ).toStrictEqual({
      ok: false,
      message: "A verification reference is required.",
    });
    expect(
      await rejectApplication(
        initial,
        form({ applicationId: UUID, verificationReference: "KYC-78" }),
      ),
    ).toStrictEqual({
      ok: true,
      message:
        "Application rejected; encrypted NIN material was erased immediately.",
    });
    expect(rpcs[0].args).toStrictEqual({
      p_application_id: UUID,
      p_admin_id: "admin-1",
      p_decision: "rejected",
      p_user_id: null,
      p_reference: "KYC-78",
      p_notes: null,
    });
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "admin-1",
      action: "application.rejected",
      entityType: "investor_application",
      entityId: UUID,
      requestId: "request-1",
    });
  });
});

describe("profile actions (web)", () => {
  it("email contacts ask for a fresh sign-in before anything else", async () => {
    useSession(601);
    for (const [action, fields] of [
      [addAccountEmail, { email: "not an email" }],
      [resendAccountEmailVerification, { emailId: "nope" }],
      [removeAccountEmail, { emailId: "nope" }],
    ] as const) {
      expect(await action(initial, form(fields))).toStrictEqual({
        ok: false,
        message: "Use a fresh sign-in link, then try again within 10 minutes.",
      });
    }
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("an administrator also needs two-factor for their own email contacts", async () => {
    vi.mocked(requireInvestor).mockResolvedValue({
      id: "admin-1",
      role: "admin",
    } as Awaited<ReturnType<typeof requireInvestor>>);
    expect(
      await addAccountEmail(initial, form({ email: "a@example.com" })),
    ).toStrictEqual({
      ok: false,
      message: "Use a fresh sign-in link, then try again within 10 minutes.",
    });
    useSession(30, "aal2");
    useDb(database(() => ({ data: { id: "email-1" }, error: null })).db);
    expect(
      (await addAccountEmail(initial, form({ email: "a@example.com" }))).ok,
    ).toBe(true);
  });

  it("then check the input, with the messages the forms show", async () => {
    expect(
      await addAccountEmail(initial, form({ email: "not an email" })),
    ).toStrictEqual({ ok: false, message: "Enter a valid email address." });
    expect(
      await removeAccountEmail(initial, form({ emailId: "nope" })),
    ).toStrictEqual({
      ok: false,
      message: "The email address is unavailable.",
    });
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("addAccountEmail stores the pending contact, emails the link and audits it", async () => {
    const { db, queries } = database(() => ({
      data: { id: "email-1" },
      error: null,
    }));
    useDb(db);
    expect(
      await addAccountEmail(initial, form({ email: " Second@Example.com " })),
    ).toStrictEqual({
      ok: true,
      message:
        "Verification sent. The address remains inactive until confirmed.",
    });
    expect(queries[0].table).toBe("account_emails");
    expect(queries[0].calls[0].args[0]).toMatchObject({
      user_id: "partner-1",
      email: "second@example.com",
      is_primary: false,
      verification_token_hash: `\\x${Buffer.from("email").toString("hex")}`,
    });
    expect(sendTransactionalEmail).toHaveBeenCalledExactlyOnceWith({
      to: "second@example.com",
      template: "account_email_verification",
      actionUrl:
        "https://portal.example/auth/email/verify?token=RAW-EMAIL-TOKEN",
      detail:
        "Confirm this address before it can receive account messages or be used to sign in.",
    });
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "partner-1",
      action: "account_email.added",
      entityType: "account_email",
      entityId: "email-1",
      requestId: "request-1",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/profile");
  });

  it("addAccountEmail explains the limit and removes the contact when the email fails", async () => {
    useDb(database(() => ({ data: null, error: { code: "23514" } })).db);
    const fields = form({ email: "second@example.com" });
    expect(await addAccountEmail(initial, fields)).toStrictEqual({
      ok: false,
      message: "You can add at most two additional email addresses.",
    });
    vi.mocked(sendTransactionalEmail).mockRejectedValueOnce(new Error("x"));
    const { db, queries } = database(() => ({
      data: { id: "email-1" },
      error: null,
    }));
    useDb(db);
    expect(await addAccountEmail(initial, fields)).toStrictEqual({
      ok: false,
      message: "The verification email could not be sent. Please try again.",
    });
    expect(queries[1].calls[0].method).toBe("delete");
    expect(filtersOf(queries[1])).toStrictEqual([
      ["eq", "id", "email-1"],
      ["eq", "user_id", "partner-1"],
    ]);
    expect(audit).not.toHaveBeenCalled();
  });

  it("resendAccountEmailVerification rotates the link of a pending contact only", async () => {
    useDb(
      database(() => ({
        data: { email: "x@example.com", verified_at: "2026-01-01", is_primary: false },
      })).db,
    );
    expect(
      await resendAccountEmailVerification(initial, form({ emailId: UUID })),
    ).toStrictEqual({
      ok: false,
      message: "Only pending additional emails can be resent.",
    });
    const { db, queries } = database((query) =>
      did(query, "maybeSingle")
        ? { data: { email: "x@example.com", verified_at: null, is_primary: false } }
        : { error: null },
    );
    useDb(db);
    expect(
      await resendAccountEmailVerification(initial, form({ emailId: UUID })),
    ).toStrictEqual({
      ok: true,
      message: "A new one-hour verification link was sent.",
    });
    for (const query of queries) {
      expect(filtersOf(query)).toContainEqual(["eq", "user_id", "partner-1"]);
    }
    expect(vi.mocked(sendTransactionalEmail).mock.calls[0][0]).toMatchObject({
      to: "x@example.com",
      template: "account_email_verification",
    });
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "partner-1",
      action: "account_email.verification_resent",
      entityType: "account_email",
      entityId: UUID,
      requestId: "request-1",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("removeAccountEmail deletes only the caller's own additional email", async () => {
    const { db, queries } = database(() => ({ data: { id: UUID } }));
    useDb(db);
    expect(
      await removeAccountEmail(initial, form({ emailId: UUID })),
    ).toStrictEqual({ ok: true, message: "The additional email was removed." });
    expect(queries[0].calls[0].method).toBe("delete");
    expect(filtersOf(queries[0])).toStrictEqual([
      ["eq", "id", UUID],
      ["eq", "user_id", "partner-1"],
      ["eq", "is_primary", false],
    ]);
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "partner-1",
      action: "account_email.removed",
      entityType: "account_email",
      entityId: UUID,
      requestId: "request-1",
    });
    useDb(database().db);
    expect(
      await removeAccountEmail(initial, form({ emailId: UUID })),
    ).toStrictEqual({
      ok: false,
      message: "The primary email cannot be removed.",
    });
  });

  const kin = {
    legalName: "Kin Person",
    relationship: "Sister",
    phone: "+256700000002",
    email: "",
    address: "Plot 2, Kampala",
  };

  it("saveNextOfKin saves the record, completes onboarding and needs no fresh sign-in", async () => {
    useSession(86_400);
    expect(
      await saveNextOfKin(initial, form({ ...kin, legalName: "K" })),
    ).toStrictEqual({
      ok: false,
      message: "Complete all required next-of-kin fields.",
    });
    const { db, queries } = database(() => ({ error: null }));
    useDb(db);
    expect(await saveNextOfKin(initial, form(kin))).toStrictEqual({
      ok: true,
      message: "Next-of-kin details saved.",
    });
    expect(queries[0].calls[0]).toStrictEqual({
      method: "upsert",
      args: [
        {
          user_id: "partner-1",
          legal_name: "Kin Person",
          relationship: "Sister",
          phone: "+256700000002",
          email: null,
          address: "Plot 2, Kampala",
        },
        { onConflict: "user_id" },
      ],
    });
    expect(queries[1].table).toBe("profiles");
    expect(filtersOf(queries[1])).toStrictEqual([["eq", "id", "partner-1"]]);
    expect(vi.mocked(revalidatePath).mock.calls).toStrictEqual([
      ["/profile"],
      ["/dashboard"],
    ]);
    expect(audit).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("requestAccountClosure disables access, audits and signs out everywhere", async () => {
    const { db, queries } = database((query) =>
      on(query, "account_closure_requests")
        ? { data: { id: "closure-1" }, error: null }
        : { error: null },
    );
    useDb(db);
    expect(
      await requestAccountClosure(
        initial,
        form({ reason: `  ${"r".repeat(1200)}  ` }),
      ),
    ).toStrictEqual({
      ok: true,
      message:
        "Access has been disabled and your closure request is awaiting staff resolution.",
    });
    expect(queries[0].calls[0].args[0]).toStrictEqual({
      user_id: "partner-1",
      reason: "r".repeat(1000),
    });
    expect(queries[1].calls).toStrictEqual([
      { method: "update", args: [{ access_status: "disabled" }] },
      { method: "eq", args: ["id", "partner-1"] },
    ]);
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: "partner-1",
      action: "account.closure_requested",
      entityType: "account_closure_request",
      entityId: "closure-1",
      requestId: "request-1",
    });
    expect(session.signOut).toHaveBeenCalledExactlyOnceWith({
      scope: "global",
    });
    // The sign-out comes after the audit entry, as before.
    expect(session.signOut.mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(audit).mock.invocationCallOrder[0],
    );
  });

  it("requestAccountClosure leaves the session alone when nothing was submitted", async () => {
    useDb(database(() => ({ data: null, error: { code: "23505" } })).db);
    expect(await requestAccountClosure(initial, form({}))).toStrictEqual({
      ok: false,
      message: "A closure request is already pending.",
    });
    expect(session.signOut).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The same commands on the agent channel.
// ---------------------------------------------------------------------------

describe("application commands called by an agent", () => {
  it("createInvitation marks the audit entry and never returns the link", async () => {
    env.server.RESEND_API_KEY = undefined;
    env.server.ALLOW_MANUAL_TEST_LINKS = "true";
    const { db } = database(() => ({ data: { id: "invitation-1" }, error: null }));
    const result = await createInvitationCommand(
      testContext("admin", { db, requestIds: ["call-request"] }),
      invitationInput.parse({ email: "new@example.com" }),
    );
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: ADMIN_ID,
      action: "invitation.issued",
      entityType: "application_invitation",
      entityId: "invitation-1",
      requestId: "call-request",
      metadata: { delivery: "manual_test", channel: "mcp", client_id: CLIENT_ID },
    });
    // What the tool wrapper sends: the browser-only link is gone.
    const sent = withoutWebOnly(result);
    expect(sent).toMatchObject({ ok: true, data: { invitationId: "invitation-1" } });
    expect(JSON.stringify(sent)).not.toContain("RAW-INVITE");
    expect(requestId).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("revokeInvitation and reissueInvitation act as the administrator", async () => {
    const revoke = database(() => ({ error: null }));
    expect(
      await revokeInvitationCommand(testContext("admin", { db: revoke.db }), {
        invitationId: UUID,
      }),
    ).toMatchObject({ ok: true, data: { invitationId: UUID } });
    expect(filtersOf(revoke.queries[0])).toStrictEqual([
      ["eq", "id", UUID],
      ["is", "used_at", null],
    ]);

    const reissue = database((query) =>
      did(query, "insert")
        ? { data: { id: OTHER_UUID }, error: null }
        : did(query, "select")
          ? { data: { id: UUID, invited_email: "x@example.com", used_at: null } }
          : { error: null },
    );
    const result = await reissueInvitationCommand(
      testContext("admin", { db: reissue.db, requestIds: ["call-request"] }),
      { invitationId: UUID },
    );
    expect(result).toMatchObject({
      ok: true,
      data: { invitationId: OTHER_UUID, supersedesId: UUID },
    });
    expect(JSON.stringify(result)).not.toContain("RAW-INVITE");
    expect(reissue.queries[2].calls[0].args[0]).toMatchObject({
      invited_email: "x@example.com",
      issued_by: ADMIN_ID,
      supersedes_id: UUID,
    });
    expect(audit).toHaveBeenLastCalledWith({
      actorId: ADMIN_ID,
      action: "invitation.reissued",
      entityType: "application_invitation",
      entityId: OTHER_UUID,
      requestId: "call-request",
      metadata: { supersedes_id: UUID, channel: "mcp", client_id: CLIENT_ID },
    });
  });

  it("approveApplication requests the first sign-in email without a browser session", async () => {
    const { db, queries, rpcs } = database((query) =>
      on(query, "investor_applications")
        ? { data: application }
        : { data: null, error: null },
    );
    const signInWithOtp = vi.fn();
    const result = await approveApplicationCommand(
      testContext("admin", { db, requestIds: ["call-request"] }),
      applicationDecisionInput.parse({
        applicationId: UUID,
        verificationReference: "KYC-77",
      }),
      { signInLinkClient: async () => ({ auth: { signInWithOtp } }) },
    );
    expect(result).toMatchObject({
      ok: true,
      data: { applicationId: UUID, userId: "user-9", alreadyApproved: false },
    });
    // Explicit columns, and nothing of the national ID.
    const columns = String(queries[0].calls[0].args[0]);
    expect(columns).not.toContain("*");
    expect(columns).not.toContain("nin");
    expect(rpcs[0].args).toMatchObject({ p_admin_id: ADMIN_ID, p_notes: null });
    expect(signInWithOtp).toHaveBeenCalledOnce();
    expect(createClient).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: ADMIN_ID,
      action: "application.approved",
      entityType: "investor_application",
      entityId: UUID,
      requestId: "call-request",
      metadata: { user_id: "user-9", channel: "mcp", client_id: CLIENT_ID },
    });
  });
});

describe("profile commands called by an agent", () => {
  it("email-contact commands refuse without the emailed code", async () => {
    const { db, queries } = database();
    const ctx = () => testContext("partner", { db });
    for (const result of [
      await addAccountEmailCommand(ctx(), { email: "a@example.com" }),
      await removeAccountEmailCommand(ctx(), { emailId: UUID }),
      await promoteAdditionalEmailCommand(ctx(), { emailId: UUID }),
      await requestPrimaryEmailChangeCommand(ctx(), { email: "a@example.com" }),
      await confirmPrimaryEmailChangeCommand(ctx(), { token: "t" }),
    ]) {
      expect(result).toMatchObject({
        ok: false,
        code: "fresh_sign_in_required",
      });
    }
    expect(queries).toHaveLength(0);
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("with the code, addAccountEmail acts for the caller and marks the audit entry", async () => {
    const { db, queries } = database(() => ({
      data: { id: "email-1" },
      error: null,
    }));
    const result = await addAccountEmailCommand(
      testContext("partner", {
        db,
        confirmationConsumed: true,
        requestIds: ["call-request"],
      }),
      emailContactInput.parse({ email: "Second@Example.com" }),
    );
    expect(result).toMatchObject({
      ok: true,
      data: { emailId: "email-1", email: "second@example.com" },
    });
    expect(JSON.stringify(result)).not.toContain("RAW-EMAIL-TOKEN");
    expect(queries[0].calls[0].args[0]).toMatchObject({ user_id: PARTNER_ID });
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: PARTNER_ID,
      action: "account_email.added",
      entityType: "account_email",
      entityId: "email-1",
      requestId: "call-request",
      metadata: { channel: "mcp", client_id: CLIENT_ID },
    });
    expect(createClient).not.toHaveBeenCalled();
    expect(requestId).not.toHaveBeenCalled();
  });

  it("an administrator's code does not open the partner-only changes", async () => {
    const { db, queries } = database();
    const ctx = () =>
      testContext("partner", { role: "admin", db, confirmationConsumed: true });
    for (const result of [
      await promoteAdditionalEmailCommand(ctx(), { emailId: UUID }),
      await requestPrimaryEmailChangeCommand(ctx(), { email: "a@example.com" }),
      await confirmPrimaryEmailChangeCommand(ctx(), { token: "t" }),
    ]) {
      expect(result).toStrictEqual({
        ok: false,
        code: "partner_accounts_only",
        message: "Primary email changes are available for partner accounts.",
      });
    }
    expect(queries).toHaveLength(0);
  });

  it("confirmPrimaryEmailChange refuses a link that belongs to someone else", async () => {
    const { db, queries } = database(() => ({
      data: {
        id: "request-9",
        user_id: "someone-else",
        new_email: "theirs@example.com",
        mode: "new_address",
        expires_at: null,
        confirmed_at: null,
        finalized_at: null,
      },
    }));
    const result = await confirmPrimaryEmailChangeCommand(
      testContext("partner", { db, confirmationConsumed: true }),
      { token: "their-token" },
    );
    expect(result).toMatchObject({
      ok: false,
      code: "confirmation_link_other_account",
    });
    expect(JSON.stringify(result)).not.toContain("theirs@example.com");
    expect(queries).toHaveLength(1);
    expect(authAdmin.updateUserById).not.toHaveBeenCalled();
  });

  it("saveNextOfKin writes only the caller's record", async () => {
    const { db, queries } = database(() => ({ error: null }));
    const result = await saveNextOfKinCommand(
      testContext("partner", { db }),
      nextOfKinInput.parse({
        legalName: "Kin Person",
        relationship: "Sister",
        phone: "+256700000002",
        email: "Kin@Example.com",
        address: "Plot 2, Kampala",
      }),
    );
    expect(result.ok).toBe(true);
    expect(queries[0].calls[0].args[0]).toMatchObject({
      user_id: PARTNER_ID,
      email: "kin@example.com",
    });
    expect(filtersOf(queries[1])).toStrictEqual([["eq", "id", PARTNER_ID]]);
  });

  it("requestAccountClosure returns the effect that ends every session", async () => {
    const { db, queries } = database((query) =>
      on(query, "account_closure_requests")
        ? { data: { id: "closure-1" }, error: null }
        : { error: null },
    );
    const result = await requestAccountClosureCommand(
      testContext("partner", { db, requestIds: ["call-request"] }),
      accountClosureInput.parse({ reason: " Moving abroad " }),
    );
    expect(result).toStrictEqual({
      ok: true,
      message:
        "Access has been disabled and your closure request is awaiting staff resolution.",
      data: { closureRequestId: "closure-1" },
      effects: [EFFECT_SIGN_OUT_EVERYWHERE],
    });
    expect(queries[0].calls[0].args[0]).toStrictEqual({
      user_id: PARTNER_ID,
      reason: "Moving abroad",
    });
    expect(filtersOf(queries[1])).toStrictEqual([["eq", "id", PARTNER_ID]]);
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: PARTNER_ID,
      action: "account.closure_requested",
      entityType: "account_closure_request",
      entityId: "closure-1",
      requestId: "call-request",
      metadata: { channel: "mcp", client_id: CLIENT_ID },
    });
    // No cookie session to sign out: the tool wrapper ends the agent's access.
    expect(createClient).not.toHaveBeenCalled();
  });

  it("a refused closure carries no effect", async () => {
    const { db } = database(() => ({ data: null, error: { code: "23505" } }));
    expect(
      await requestAccountClosureCommand(testContext("partner", { db }), {}),
    ).toStrictEqual({
      ok: false,
      code: "closure_already_pending",
      message: "A closure request is already pending.",
    });
  });
});

// ---------------------------------------------------------------------------
// The tools.
// ---------------------------------------------------------------------------

describe("onboarding and profile tools", () => {
  // Straight from this area's own list, so the file does not depend on the
  // other areas' tools; the registry checks at load that the list is complete.
  const tool = (name: string) =>
    onboardingProfileTools.find((item) => item.meta.name === name)!;

  it("use the commands' own input schemas", () => {
    expect(invitationInput).toBe(invitationSchema);
    expect(nextOfKinInput).toBe(nextOfKinSchema);
    for (const [name, schema] of [
      ["admin_create_invitation", invitationInput],
      ["admin_revoke_invitation", invitationIdInput],
      ["admin_reissue_invitation", invitationIdInput],
      ["admin_approve_application", applicationDecisionInput],
      ["admin_reject_application", applicationDecisionInput],
      ["partner_save_next_of_kin", nextOfKinInput],
      ["partner_add_email_contact", emailContactInput],
      ["partner_request_primary_email_change", emailContactInput],
      ["partner_resend_email_verification", emailContactIdInput],
      ["partner_remove_email_contact", emailContactIdInput],
      ["partner_promote_email_contact", emailContactIdInput],
      ["partner_get_primary_email_change", primaryEmailConfirmationInput],
      ["partner_confirm_primary_email_change", primaryEmailConfirmationInput],
      ["partner_request_account_closure", accountClosureInput],
    ] as const) {
      expect(tool(name).meta.inputSchema, name).toBe(schema);
    }
  });

  it("ask for the emailed code exactly where the portal asks for a fresh sign-in", () => {
    const critical = onboardingProfileToolMeta
      .filter((meta) => meta.critical)
      .map((meta) => meta.name)
      .sort();
    expect(critical).toStrictEqual([
      "partner_add_email_contact",
      "partner_confirm_primary_email_change",
      "partner_promote_email_contact",
      "partner_remove_email_contact",
      "partner_request_primary_email_change",
      "partner_resend_email_verification",
    ]);
    for (const name of critical) expect(tool(name).preview, name).toBeTypeOf("function");
  });

  it("declare every email a call sends directly", () => {
    const emails = Object.fromEntries(
      onboardingProfileToolMeta
        .filter((meta) => meta.emailCount > 0)
        .map((meta) => [meta.name, meta.emailCount]),
    );
    expect(emails).toStrictEqual({
      admin_create_invitation: 1,
      admin_reissue_invitation: 1,
      admin_approve_application: 1,
      partner_add_email_contact: 1,
      partner_resend_email_verification: 1,
      partner_request_primary_email_change: 1,
    });
  });

  describe("admin_list_applications", () => {
    const row = { id: UUID, legal_name: "Jane Applicant", status: "submitted" };

    it("reads the page's own columns and pages with an opaque cursor", async () => {
      const { db, queries } = database((query) =>
        did(query, "range")
          ? { data: [row, { ...row, id: OTHER_UUID }], count: 7, error: null }
          : { count: 3, error: null },
      );
      const result = await tool("admin_list_applications").handler(
        testContext("admin", { db }),
        { limit: 1 },
        call,
      );
      expect(result).toMatchObject({
        ok: true,
        data: {
          items: [row],
          next_cursor: encodeCursor({ offset: 1 }),
          total: 7,
          pending_count: 3,
        },
      });
      const list = queries.find((query) => did(query, "range"))!;
      expect(list.table).toBe("investor_applications");
      const columns = String(list.calls[0].args[0]);
      expect(columns).toBe(
        "id,legal_name,email,phone,date_of_birth,address,district,country,created_at,reviewed_at,status",
      );
      expect(filtersOf(list)).toStrictEqual([["eq", "status", "submitted"]]);
      // One row more than the limit, to know whether there is a next page.
      expect(list.calls.at(-1)).toStrictEqual({ method: "range", args: [0, 1] });
    });

    it("lists the history from a cursor, and ends quietly past the last row", async () => {
      const { db, queries } = database((query) =>
        did(query, "range")
          ? { data: null, count: null, error: { code: "PGRST103" } }
          : { count: 0, error: null },
      );
      const result = await tool("admin_list_applications").handler(
        testContext("admin", { db }),
        { view: "history", limit: 10, cursor: encodeCursor({ offset: 50 }) },
        call,
      );
      expect(result).toMatchObject({
        ok: true,
        data: { items: [], next_cursor: null, total: null },
      });
      const list = queries.find((query) => did(query, "range"))!;
      expect(filtersOf(list)).toStrictEqual([
        ["in", "status", ["approved", "rejected", "abandoned"]],
      ]);
      expect(list.calls.at(-1)).toStrictEqual({ method: "range", args: [50, 60] });
    });

    it("refuses a cursor it did not issue, and reports a failed read", async () => {
      const { db, queries } = database();
      expect(
        await tool("admin_list_applications").handler(
          testContext("admin", { db }),
          { cursor: "garbage" },
          call,
        ),
      ).toMatchObject({ ok: false, code: "invalid_cursor" });
      expect(queries).toHaveLength(0);
      const failing = database((query) =>
        did(query, "range") ? { data: null, error: { code: "XX000" } } : { count: 0 },
      );
      expect(
        await tool("admin_list_applications").handler(
          testContext("admin", { db: failing.db }),
          {},
          call,
        ),
      ).toMatchObject({
        ok: false,
        code: "applications_unavailable",
        retryable: true,
      });
    });
  });

  it("admin_list_invitations shows each invitation's status and never its token", async () => {
    const soon = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const invitation = (id: string, extra: Record<string, unknown>) => ({
      id,
      invited_email: `${id}@example.com`,
      created_at: past,
      expires_at: soon,
      used_at: null,
      revoked_at: null,
      ...extra,
    });
    const { db, queries } = database((query) =>
      did(query, "range")
        ? {
            data: [
              invitation("a", {}),
              invitation("b", { used_at: past }),
              invitation("c", { revoked_at: past }),
              invitation("d", { expires_at: past }),
            ],
            count: 4,
            error: null,
          }
        : { count: 0, error: null },
    );
    const result = await tool("admin_list_invitations").handler(
      testContext("admin", { db }),
      {},
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        items: [
          { id: "a", status: "active" },
          { id: "b", status: "used" },
          { id: "c", status: "revoked" },
          { id: "d", status: "expired" },
        ],
        next_cursor: null,
        total: 4,
      },
    });
    const list = queries.find((query) => did(query, "range"))!;
    expect(list.table).toBe("application_invitations");
    expect(String(list.calls[0].args[0])).toBe(
      "id,invited_email,created_at,expires_at,used_at,revoked_at",
    );
  });

  it("admin_approve_application sends the first sign-in request through a client with no session", async () => {
    const signInWithOtp = vi.fn();
    vi.mocked(createSupabaseClient).mockReturnValue({
      auth: { signInWithOtp },
    } as unknown as ReturnType<typeof createSupabaseClient>);
    const { db } = database((query) =>
      on(query, "investor_applications")
        ? { data: application }
        : { data: null, error: null },
    );
    const result = await tool("admin_approve_application").handler(
      testContext("admin", { db }),
      { applicationId: UUID, verificationReference: "KYC-77" },
      call,
    );
    expect(result).toMatchObject({ ok: true });
    // The publishable key, never the service key, and nothing kept.
    expect(createSupabaseClient).toHaveBeenCalledExactlyOnceWith(
      "https://db.example",
      "publishable",
      {
        auth: {
          flowType: "pkce",
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
    expect(signInWithOtp).toHaveBeenCalledExactlyOnceWith({
      email: "jane@example.com",
      options: {
        shouldCreateUser: false,
        emailRedirectTo: "https://portal.example/auth/confirm",
      },
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("partner_get_profile returns what the profile page shows, read for the caller only", async () => {
    const { db, queries } = database((query) => {
      if (on(query, "next_of_kin"))
        return { data: { legal_name: "Kin Person", relationship: "Sister" } };
      if (on(query, "account_emails"))
        return {
          data: [
            { id: "e1", email: "partner@example.com", is_primary: true, verified_at: "x" },
            { id: "e2", email: "alias@example.com", is_primary: false, verified_at: null },
          ],
        };
      if (on(query, "primary_email_change_requests"))
        return {
          data: { new_email: "next@example.com", mode: "new_address", expires_at: "2027-01-01" },
        };
      if (on(query, "agreement_versions"))
        return { data: [{ id: UUID, version: "2026.2", title: "Agreement" }] };
      return { data: null };
    });
    const result = await tool("partner_get_profile").handler(
      testContext("partner", { db }),
      {},
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        legal_name: "Test Partner",
        email: "partner@example.com",
        kyc_status: "verified",
        email_contacts: [
          { id: "e1", email: "partner@example.com", status: "primary" },
          { id: "e2", email: "alias@example.com", status: "pending" },
        ],
        pending_primary_email_change: {
          new_email: "next@example.com",
          mode: "new_address",
          expires_at: "2027-01-01",
        },
        next_of_kin: { legal_name: "Kin Person", relationship: "Sister" },
        standing_reinvest_authorization: null,
        standing_terms_available: [
          { id: UUID, version: "2026.2", title: "Agreement" },
        ],
      },
    });
    for (const query of queries) {
      expect(String(query.calls[0].args[0])).not.toContain("*");
      expect(String(query.calls[0].args[0])).not.toContain("token");
      if (query.table === "agreement_versions") continue;
      expect(filtersOf(query), query.table).toContainEqual([
        "eq",
        query.table === "maturity_reinvest_authorizations"
          ? "investor_id"
          : "user_id",
        PARTNER_ID,
      ]);
    }
  });

  describe("email-contact previews", () => {
    const contacts = (alias: Record<string, unknown> = {}) => [
      { id: "e1", email: "partner@example.com", is_primary: true, verified_at: "x" },
      { id: UUID, email: "alias@example.com", is_primary: false, verified_at: "x", ...alias },
    ];
    const state = (rows: unknown[], pending: unknown = null) =>
      database((query) =>
        on(query, "account_emails") ? { data: rows } : { data: pending },
      );
    const previewOf = async (
      name: string,
      input: Record<string, unknown>,
      db: unknown,
      role: "investor" | "admin" = "investor",
    ) => tool(name).preview!(testContext("partner", { db, role }), input);
    const summaryOf = async (
      name: string,
      input: Record<string, unknown>,
      db: unknown,
    ) => {
      const preview = await previewOf(name, input, db);
      if (!preview.ok) throw new Error(`preview failed: ${preview.code}`);
      return preview.data;
    };

    it("add: names the new address and the contacts held now, read for the caller only", async () => {
      const { db, queries } = state(contacts());
      const { summary, revision } = await summaryOf(
        "partner_add_email_contact",
        { email: "new@example.com" },
        db,
      );
      expect(summary).toContain("Add new@example.com");
      expect(summary).toContain("Test Partner");
      expect(summary).toContain("- partner@example.com (primary)");
      expect(summary).toContain("- alias@example.com (verified)");
      expect(revision).toMatch(/^[0-9a-f]{64}$/);
      for (const query of queries) {
        expect(filtersOf(query)).toContainEqual(["eq", "user_id", PARTNER_ID]);
      }
      // A code issued for one set of contacts is refused once they change.
      const again = await summaryOf(
        "partner_add_email_contact",
        { email: "new@example.com" },
        state(contacts()).db,
      );
      expect(again.revision).toBe(revision);
      const changed = await summaryOf(
        "partner_add_email_contact",
        { email: "new@example.com" },
        state(contacts({ verified_at: null })).db,
      );
      expect(changed.revision).not.toBe(revision);
    });

    it("remove and resend: name the address, and refuse before any code is sent", async () => {
      const removal = await summaryOf(
        "partner_remove_email_contact",
        { emailId: UUID },
        state(contacts()).db,
      );
      expect(removal.summary).toContain("Remove alias@example.com (verified)");
      expect(
        await previewOf(
          "partner_remove_email_contact",
          { emailId: "e1" },
          state(contacts()).db,
        ),
      ).toMatchObject({ ok: false, code: "primary_email_not_removable" });
      expect(
        await previewOf(
          "partner_remove_email_contact",
          { emailId: OTHER_UUID },
          state(contacts()).db,
        ),
      ).toMatchObject({ ok: false, code: "primary_email_not_removable" });

      const resend = await summaryOf(
        "partner_resend_email_verification",
        { emailId: UUID },
        state(contacts({ verified_at: null })).db,
      );
      expect(resend.summary).toContain(
        "new one-hour verification link to alias@example.com",
      );
      expect(
        await previewOf(
          "partner_resend_email_verification",
          { emailId: UUID },
          state(contacts()).db,
        ),
      ).toMatchObject({ ok: false, code: "email_not_pending" });
    });

    it("promote: shows the old and the new primary, and changes revision with a pending change", async () => {
      const { summary, revision } = await summaryOf(
        "partner_promote_email_contact",
        { emailId: UUID },
        state(contacts()).db,
      );
      expect(summary).toContain(
        "Make alias@example.com the primary email of Test Partner's account in place of partner@example.com",
      );
      expect(
        await previewOf(
          "partner_promote_email_contact",
          { emailId: UUID },
          state(contacts({ verified_at: null })).db,
        ),
      ).toMatchObject({ ok: false, code: "email_not_verified_contact" });
      const pending = { new_email: "next@example.com", mode: "new_address", expires_at: null };
      expect(
        await previewOf(
          "partner_promote_email_contact",
          { emailId: UUID },
          state(contacts(), pending).db,
        ),
      ).toMatchObject({ ok: false, code: "change_already_pending" });
      const request = await summaryOf(
        "partner_request_primary_email_change",
        { email: "next@example.com" },
        state(contacts(), pending).db,
      );
      expect(request.summary).toContain(
        "from partner@example.com to next@example.com",
      );
      expect(request.revision).not.toBe(revision);
    });

    it("add and request: refuse what the command would refuse, before any code is sent", async () => {
      const second = {
        id: OTHER_UUID,
        email: "second@example.com",
        is_primary: false,
        verified_at: null,
      };
      for (const email of ["partner@example.com", "alias@example.com"]) {
        expect(
          await previewOf("partner_add_email_contact", { email }, state(contacts()).db),
          email,
        ).toMatchObject({ ok: false, code: "email_not_added" });
      }
      expect(
        await previewOf(
          "partner_add_email_contact",
          { email: "third@example.com" },
          state([...contacts(), second]).db,
        ),
      ).toMatchObject({ ok: false, code: "too_many_email_contacts" });

      expect(
        await previewOf(
          "partner_request_primary_email_change",
          { email: "partner@example.com" },
          state(contacts()).db,
        ),
      ).toMatchObject({ ok: false, code: "already_primary" });
      expect(
        await previewOf(
          "partner_request_primary_email_change",
          { email: "alias@example.com" },
          state(contacts()).db,
        ),
      ).toMatchObject({ ok: false, code: "already_a_contact" });
      const pendingUntil = (expires_at: string) => ({
        new_email: "next@example.com",
        mode: "new_address",
        expires_at,
      });
      const live = pendingUntil(new Date(Date.now() + 3_600_000).toISOString());
      const refused = await previewOf(
        "partner_request_primary_email_change",
        { email: "other@example.com" },
        state(contacts(), live).db,
      );
      expect(refused).toMatchObject({ ok: false, code: "change_already_pending" });
      expect(!refused.ok && refused.message).toContain("next@example.com");
      // The same address again is a resend, and says so.
      const resend = await summaryOf(
        "partner_request_primary_email_change",
        { email: "next@example.com" },
        state(contacts(), live).db,
      );
      expect(resend.summary).toContain("already requested");
      // An expired request does not block: the command clears it.
      const afterExpiry = await summaryOf(
        "partner_request_primary_email_change",
        { email: "other@example.com" },
        state(contacts(), pendingUntil("2020-01-01T00:00:00Z")).db,
      );
      expect(afterExpiry.summary).toContain(
        "from partner@example.com to other@example.com",
      );
      expect(afterExpiry.summary).not.toContain("already requested");
    });

    it("an email that could not be sent leaves nothing behind, so the same code may be used again", async () => {
      for (const [command, input] of [
        [addAccountEmailCommand, { email: "new@example.com" }],
        [requestPrimaryEmailChangeCommand, { email: "new@example.com" }],
      ] as const) {
        vi.mocked(sendTransactionalEmail).mockRejectedValueOnce(new Error("x"));
        const { db, queries } = database((query) =>
          did(query, "insert") ? { data: { id: "row-1" }, error: null } : { data: null },
        );
        expect(
          await command(
            testContext("partner", { db, confirmationConsumed: true }),
            input,
          ),
        ).toMatchObject({
          ok: false,
          code: "verification_email_failed",
          retryable: true,
        });
        const removal = queries.at(-1)!;
        expect(did(removal, "delete")).toBe(true);
        expect(filtersOf(removal as RecordedQuery)).toStrictEqual([
          ["eq", "id", "row-1"],
          ["eq", "user_id", PARTNER_ID],
        ]);
      }
    });

    it("the partner-only changes send an administrator no code", async () => {
      for (const [name, input] of [
        ["partner_promote_email_contact", { emailId: UUID }],
        ["partner_request_primary_email_change", { email: "a@example.com" }],
        ["partner_confirm_primary_email_change", { token: "t" }],
      ] as const) {
        const { db, queries } = state(contacts());
        expect(await previewOf(name, input, db, "admin"), name).toMatchObject({
          ok: false,
          code: "partner_accounts_only",
        });
        expect(queries).toHaveLength(0);
      }
    });

    const request = (extra: Record<string, unknown> = {}) =>
      database(() => ({
        data: {
          user_id: PARTNER_ID,
          new_email: "next@example.com",
          mode: "new_address",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          finalized_at: null,
          ...extra,
        },
      }));

    it("confirm: shows the old and the new address, and keeps the token out of the revision", async () => {
      const { db, queries } = request();
      const { summary, revision } = await summaryOf(
        "partner_confirm_primary_email_change",
        { token: "SECRET-TOKEN" },
        db,
      );
      expect(summary).toContain(
        "from partner@example.com to next@example.com",
      );
      expect(summary).toContain("partner@example.com is removed from the account");
      expect(summary).not.toContain("SECRET-TOKEN");
      expect(revision).toMatch(/^[0-9a-f]{64}$/);
      // Looked up by the token's fingerprint; the hash is never selected.
      expect(filtersOf(queries[0])).toStrictEqual([
        [
          "eq",
          "token_hash",
          `\\x${Buffer.from("account-email:SECRET-TOKEN").toString("hex")}`,
        ],
      ]);
      expect(String(queries[0].calls[0].args[0])).not.toContain("token");
      const other = await summaryOf(
        "partner_confirm_primary_email_change",
        { token: "SECRET-TOKEN" },
        request({ new_email: "other@example.com" }).db,
      );
      expect(other.revision).not.toBe(revision);
    });

    it("confirm and review: say what a link is without telling whose it is", async () => {
      const cases = [
        [request({ user_id: "someone-else" }), "confirmation_link_other_account", "foreign"],
        [request({ finalized_at: "2026-12-01" }), "change_already_complete", "complete"],
        [request({ expires_at: "2020-01-01T00:00:00Z" }), "confirmation_link_expired", "expired"],
        [request({ mode: "promote_alias" }), "confirmation_link_invalid", "invalid"],
        [database(), "confirmation_link_invalid", "invalid"],
      ] as const;
      for (const [db, code, status] of cases) {
        expect(
          await previewOf(
            "partner_confirm_primary_email_change",
            { token: "t" },
            db.db,
          ),
        ).toMatchObject({ ok: false, code });
        const review = await tool("partner_get_primary_email_change").handler(
          testContext("partner", { db: db.db }),
          { token: "t" },
          call,
        );
        expect(review).toMatchObject({ ok: true, data: { status } });
        if (status === "foreign")
          expect(JSON.stringify(review)).not.toContain("next@example.com");
      }
      const ready = await tool("partner_get_primary_email_change").handler(
        testContext("partner", { db: request().db }),
        { token: "SECRET-TOKEN" },
        call,
      );
      expect(ready).toMatchObject({
        ok: true,
        data: {
          status: "ready",
          current_email: "partner@example.com",
          new_email: "next@example.com",
        },
      });
      expect(JSON.stringify(ready)).not.toContain("SECRET-TOKEN");
    });
  });

  it("the email-contact tools run their commands once the code was consumed", async () => {
    const { db } = database(() => ({ data: { id: UUID }, error: null }));
    const result = await tool("partner_remove_email_contact").handler(
      testContext("partner", { db, confirmationConsumed: true }),
      { emailId: UUID },
      call,
    );
    expect(result).toMatchObject({ ok: true, data: { emailId: UUID } });
    expect(
      await tool("partner_remove_email_contact").handler(
        testContext("partner", { db }),
        { emailId: UUID },
        call,
      ),
    ).toMatchObject({ ok: false, code: "fresh_sign_in_required" });
  });

  it("partner_request_account_closure hands the sign-out effect to the wrapper", async () => {
    const { db } = database((query) =>
      on(query, "account_closure_requests")
        ? { data: { id: "closure-1" }, error: null }
        : { error: null },
    );
    const closure = tool("partner_request_account_closure");
    expect(closure.meta).toMatchObject({ destructive: true, critical: false });
    expect(
      await closure.handler(testContext("partner", { db }), {}, call),
    ).toMatchObject({
      ok: true,
      data: { closureRequestId: "closure-1" },
      effects: [EFFECT_SIGN_OUT_EVERYWHERE],
    });
  });
});
