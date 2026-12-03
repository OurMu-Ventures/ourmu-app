import type { Metadata } from "next";
import { requireAdmin } from "@/lib/auth";
import { dateTime } from "@/lib/format";
import { createAdminClient } from "@/lib/supabase/admin";
export const metadata: Metadata = { title: "Audit events" };

export default async function AuditPage() {
  await requireAdmin();
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("audit_events")
    .select("id,actor_id,action,entity_type,entity_id,request_id,created_at")
    .order("created_at", { ascending: false })
    .limit(250);
  return (
    <>
      <p className="eyebrow">Append-only history</p>
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>Audit events</h1>
      {error ? (
        <p className="notice" role="alert">
          Audit events are unavailable.
        </p>
      ) : data?.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Action</th>
                <th scope="col">Entity</th>
                <th scope="col">Actor</th>
                <th scope="col">Request</th>
              </tr>
            </thead>
            <tbody>
              {data.map((item) => (
                <tr key={item.id}>
                  <td>{dateTime(item.created_at)}</td>
                  <td>{item.action}</td>
                  <td>
                    {item.entity_type} · {item.entity_id ?? "—"}
                  </td>
                  <td>{item.actor_id ?? "system"}</td>
                  <td>{item.request_id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No audit events yet.</p>
      )}
    </>
  );
}
