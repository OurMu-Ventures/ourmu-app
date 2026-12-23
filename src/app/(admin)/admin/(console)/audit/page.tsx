import type { Metadata } from "next";
import { requireAdmin } from "@/lib/auth";
import { dateTime } from "@/lib/format";
import { agentCallsForEvents, listRecentAuditEvents } from "@/lib/queries/audit";
import { createAdminClient } from "@/lib/supabase/admin";
export const metadata: Metadata = { title: "Audit events" };

export default async function AuditPage() {
  await requireAdmin();
  const { data, error } = await listRecentAuditEvents(createAdminClient());
  // Which of these events were made by an AI agent. The marker is extra
  // information, so the page still renders without it.
  const agentCalls = await agentCallsForEvents(data ?? []);
  return (
    <>
      <p className="eyebrow">Append-only history</p>
      <h1 className="page-title">Audit events</h1>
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
              {data.map((item) => {
                const agentCall = agentCalls.get(item.request_id);
                return (
                  <tr key={item.id}>
                    <td>{dateTime(item.created_at)}</td>
                    <td>{item.action}</td>
                    <td>
                      {item.entity_type} · {item.entity_id ?? "—"}
                    </td>
                    <td>
                      {item.actor_id ?? "system"}
                      {agentCall && (
                        <>
                          <br />
                          <span
                            className="badge"
                            title={`Made by an AI agent with the tool ${agentCall.tool}`}
                          >
                            Agent · {agentCall.clientName ?? "Unknown app"}
                          </span>
                        </>
                      )}
                    </td>
                    <td>{item.request_id}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No audit events yet.</p>
      )}
    </>
  );
}
