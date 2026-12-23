import "server-only";

import type { CommandDb } from "@/lib/commands/context";

// Reads behind Admin → Settings, shared by the page and the MCP tools. Each
// takes the service-role client the caller already holds: the page after
// requireAdmin(), a tool from its administrator context.

type Reader = Pick<CommandDb, "from">;

/** The receiving bank instructions partners are shown now, or null. */
export async function getActiveBankInstructions(db: Reader) {
  const { data, error } = await db
    .from("bank_instructions")
    .select(
      "id,updated_at,bank_name,account_name,account_number,branch,swift_code,instructions",
    )
    .eq("is_active", true)
    .maybeSingle();
  if (error) throw error;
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
  const row = await getActiveBankInstructions(db);
  const bankInstructions = row && {
    bank_name: row.bank_name,
    account_name: row.account_name,
    account_number: row.account_number,
    branch: row.branch,
    swift_code: row.swift_code,
    instructions: row.instructions,
  };
  const maturityEmailSettings = await getMaturityEmailSettings(db);
  return { bankInstructions, maturityEmailSettings };
}
