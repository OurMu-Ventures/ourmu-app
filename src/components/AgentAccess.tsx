import {
  AdminRevokeAgentForm,
  AgentAccessSwitchForm,
  RevokeAllAgentsForm,
  RevokeOwnAgentForm,
} from "@/components/agent-access";
import { dateTime, enumLabel } from "@/lib/format";
import { MCP_CALLS_PER_HOUR, MCP_WRITES_PER_HOUR } from "@/lib/mcp/limits";
import type {
  McpCallListItem,
  McpGrantListItem,
  McpSettings,
} from "@/lib/mcp/types";
import { grantLimitStatus, refusalLabel } from "@/lib/mcp/usage";

// Lists of connected AI apps ("agents"): a partner's own on the profile page,
// and everyone's, with recent activity, in Admin → Settings → Agent access.

function appLabel(
  grant: Pick<McpGrantListItem, "clientName" | "redirectHost">,
) {
  return grant.redirectHost
    ? `${grant.clientName} (${grant.redirectHost})`
    : grant.clientName;
}

/** Profile → Connected agents. `grants` are the person's own live grants. */
export function ConnectedAgents({ grants }: { grants: McpGrantListItem[] }) {
  if (!grants.length) {
    return <p className="muted">No AI apps are connected to your account.</p>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">App</th>
            <th scope="col">Connected</th>
            <th scope="col">Last used</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {grants.map((grant) => (
            <tr key={grant.grantId}>
              <td>{appLabel(grant)}</td>
              <td>{dateTime(grant.approvedAt)}</td>
              <td>
                {grant.lastUsedAt ? dateTime(grant.lastUsedAt) : "Not yet"}
              </td>
              <td>
                <RevokeOwnAgentForm clientId={grant.clientId} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Admin → Settings → Agent access. */
export function AgentAccessAdmin({
  settings,
  grants,
  calls,
}: {
  settings: McpSettings;
  grants: McpGrantListItem[];
  calls: McpCallListItem[];
}) {
  const live = grants.filter((grant) => !grant.revokedAt);
  const flagged = live.filter((grant) => {
    const status = grantLimitStatus(grant);
    return status.nearLimit || status.refusedRecently;
  });
  return (
    <>
      <p className="muted">
        A connected AI app can do everything its account holder can do in the
        portal. Each person approves their own app; administrators approve with
        an authenticator code.
      </p>
      <AgentAccessSwitchForm enabled={settings.enabled} />

      <h3>Connected apps</h3>
      {flagged.length > 0 && (
        <p className="notice" role="status">
          {flagged.length === 1
            ? "1 connection is near an hourly limit or was refused in the last 24 hours."
            : `${flagged.length} connections are near an hourly limit or were refused in the last 24 hours.`}
        </p>
      )}
      {live.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col">App</th>
                <th scope="col">Approved</th>
                <th scope="col">Last used</th>
                <th scope="col">Last hour</th>
                <th scope="col">Limits</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {live.map((grant) => {
                const status = grantLimitStatus(grant);
                return (
                  <tr key={grant.grantId}>
                    <td>
                      {grant.userName}
                      <br />
                      <small className="muted">
                        {enumLabel(grant.userRole)}
                      </small>
                    </td>
                    <td>{appLabel(grant)}</td>
                    <td>
                      {dateTime(grant.approvedAt)}
                      {grant.userRole === "admin" && (
                        <>
                          <br />
                          <small className="muted">
                            {grant.mfaVerifiedAt
                              ? `Two-factor ${dateTime(grant.mfaVerifiedAt)}`
                              : "No two-factor"}
                          </small>
                        </>
                      )}
                    </td>
                    <td>
                      {grant.lastUsedAt
                        ? dateTime(grant.lastUsedAt)
                        : "Not yet"}
                    </td>
                    <td>
                      {grant.callsLastHour} of {MCP_CALLS_PER_HOUR} calls
                      <br />
                      {grant.writesLastHour} of {MCP_WRITES_PER_HOUR} changes
                    </td>
                    <td>
                      {status.nearLimit && (
                        <span className="badge">Near limit</span>
                      )}{" "}
                      {status.refusedRecently && (
                        <span className="badge">Refused recently</span>
                      )}
                      {grant.refusals > 0 ? (
                        <>
                          {(status.nearLimit || status.refusedRecently) && (
                            <br />
                          )}
                          <small className="muted">
                            {grant.refusals} refused
                            {grant.lastRefusedAt
                              ? `, last ${dateTime(grant.lastRefusedAt)}: ${refusalLabel(grant.lastRefusalCode)}`
                              : ""}
                          </small>
                        </>
                      ) : (
                        !status.nearLimit && !status.refusedRecently && "—"
                      )}
                    </td>
                    <td>
                      <AdminRevokeAgentForm
                        userId={grant.userId}
                        clientId={grant.clientId}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No AI apps are connected.</p>
      )}
      {live.length > 0 && <RevokeAllAgentsForm />}

      <h3>Recent agent calls</h3>
      {calls.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Account</th>
                <th scope="col">App</th>
                <th scope="col">Tool</th>
                <th scope="col">Result</th>
                <th scope="col">Request</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((call) => (
                <tr key={call.callId}>
                  <td>{dateTime(call.createdAt)}</td>
                  <td>{call.userName}</td>
                  <td>{call.clientName ?? "Unknown app"}</td>
                  <td>
                    {call.tool}
                    <br />
                    <small className="muted">
                      {call.kind === "read" ? "Read" : "Change"}
                      {call.directEmails > 0
                        ? ` · ${call.directEmails} email${call.directEmails === 1 ? "" : "s"}`
                        : ""}
                    </small>
                  </td>
                  <td>
                    {enumLabel(call.outcome)}
                    {call.errorCode ? (
                      <>
                        <br />
                        <small className="muted">{call.errorCode}</small>
                      </>
                    ) : null}
                  </td>
                  <td>{call.requestId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No agent calls yet.</p>
      )}
    </>
  );
}
