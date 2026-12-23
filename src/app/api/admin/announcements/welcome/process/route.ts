import { createClient } from "@/lib/supabase/server";
import { getCurrentProfile } from "@/lib/auth";
import { processWelcomeCampaignBatch } from "@/lib/commands/announcements";
import { webContext } from "@/lib/commands/context";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  let sameOrigin = false;
  try {
    sameOrigin = !!origin && new URL(origin).origin === new URL(request.url).origin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin)
    return Response.json({ ok: false, error: "Same-origin request required." }, { status: 403 });

  const profile = await getCurrentProfile();
  if (!profile || profile.role !== "admin" || profile.access_status !== "active")
    return Response.json({ ok: false, error: "An active admin session is required." }, { status: 401 });

  const supabase = await createClient();
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel !== "aal2")
    return Response.json({ ok: false, error: "A current admin MFA session is required." }, { status: 403 });

  const result = await processWelcomeCampaignBatch(
    webContext.admin(profile, { createAdminClient }),
  );
  if (!result.ok)
    return Response.json(
      { ok: false, error: result.message },
      { status: result.code === "campaign_not_released" ? 409 : 500 },
    );
  return Response.json(
    { ok: true, ...result.data },
    { headers: { "Cache-Control": "no-store" } },
  );
}
