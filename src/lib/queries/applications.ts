import type { ApplicationView } from "@/lib/application-views";
import type { CommandDb } from "@/lib/commands/context";

// Reads behind Admin → Applications (review, history and invitations), shared
// by the page and the MCP tools. Each takes the service-role client the caller
// already holds: the page after requireAdmin(), a tool from its administrator
// context. The column lists are exactly what the page shows: no review
// references or notes, and nothing of the national ID.

type Reader = Pick<CommandDb, "from">;

/** How many applications are waiting for review (a count, no rows). */
export function pendingApplicationsCount(db: Reader) {
  return db
    .from("investor_applications")
    .select("id", { count: "exact", head: true })
    .eq("status", "submitted");
}

/**
 * Rows `start` to `end` (inclusive) of one tab, with the tab's total count.
 * review: submitted applications, oldest first. history: decided or abandoned
 * applications, newest first. invitations: every invitation, newest first.
 */
export function applicationListQuery(
  db: Reader,
  tab: ApplicationView,
  start: number,
  end: number,
) {
  if (tab === "invitations") {
    return db
      .from("application_invitations")
      .select("id,invited_email,created_at,expires_at,used_at,revoked_at", {
        count: "exact",
      })
      .order("created_at", { ascending: false })
      .order("id")
      .range(start, end);
  }
  let query = db
    .from("investor_applications")
    .select(
      "id,legal_name,email,phone,date_of_birth,address,district,country,created_at,reviewed_at,status",
      { count: "exact" },
    );
  query =
    tab === "review"
      ? query.eq("status", "submitted")
      : query.in("status", ["approved", "rejected", "abandoned"]);
  return query
    .order("created_at", { ascending: tab === "review" })
    .order("id")
    .range(start, end);
}
