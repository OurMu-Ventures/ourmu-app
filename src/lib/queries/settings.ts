import "server-only";

import type { CommandDb } from "@/lib/commands/context";

// Reads behind Admin → Settings, shared by the page and the MCP tools. Each
// takes the service-role client the caller already holds: the page after
// requireAdmin(), a tool from its administrator context.

type Reader = Pick<CommandDb, "from">;

/** The receiving bank instructions partners are shown now, or null. */
export async function getActiveBankInstructions(db: Reader) {
  const { data } = await db
    .from("bank_instructions")
    .select(
      "bank_name,account_name,account_number,branch,swift_code,instructions",
    )
    .eq("is_active", true)
    .maybeSingle();
  return data ?? null;
}

/** Who is copied on maturity emails, and whether that is switched on. */
export async function getMaturityEmailSettings(db: Reader) {
  const { data } = await db
    .from("maturity_email_settings")
    .select("contacts,enabled,revision,updated_at")
    .eq("id", true)
    .maybeSingle();
  return data ?? null;
}

/** Everything the settings page shows. */
export async function getAdminSettings(db: Reader) {
  const bankInstructions = await getActiveBankInstructions(db);
  const maturityEmailSettings = await getMaturityEmailSettings(db);
  return { bankInstructions, maturityEmailSettings };
}
