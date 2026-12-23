import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import { isEmailDeferralCode } from "@/lib/email/quota";
import { parseJobDispatchHealth } from "@/lib/job-health";

// Reads behind Admin → Jobs, shared by the page and the MCP tools.

type Reader = Pick<CommandDb, "from" | "rpc">;

/**
 * The columns the jobs table shows. Never `payload`: it holds recipient
 * addresses and message data the page does not display.
 */
const JOB_COLUMNS =
  "id,created_at,kind,entity_type,entity_id,status,attempts,max_attempts,last_error_code,available_at,cc_review_required,provider_message_id";

/** How many of the newest jobs the page lists (plus every job flagged for review). */
export const JOBS_PAGE_LIMIT = 250;
/** How many recent worker runs the page lists. */
export const WORKER_RUNS_PAGE_LIMIT = 20;

// public.job_worker_recent_runs. The generated types mark every column
// non-null, but codes and reasons are null when a run did not record them.
export type WorkerRun = {
  id: number;
  route: string;
  trigger: string;
  started_at: string;
  finished_at: string;
  ok: boolean;
  error_code: string | null;
  stop_reason: string | null;
  maintenance_status: string | null;
  claimed: number;
  succeeded: number;
  failed: number;
  deferred: number;
  unclaimable: number;
};

/**
 * The jobs the page lists: every job whose team copy needs review first, then
 * the newest 250.
 */
export async function getVisibleJobs(db: Pick<CommandDb, "from">) {
  const [{ data, error: jobsError }, { data: flaggedJobsData }] =
    await Promise.all([
      db
        .from("jobs")
        .select(JOB_COLUMNS)
        .order("created_at", { ascending: false })
        .limit(JOBS_PAGE_LIMIT),
      db
        .from("jobs")
        .select(JOB_COLUMNS)
        .eq("cc_review_required", true)
        .order("created_at", { ascending: false }),
    ]);
  const flaggedJobs = flaggedJobsData ?? [];
  const visibleJobs = [
    ...flaggedJobs,
    ...(data ?? []).filter(
      (job) => !flaggedJobs.some((flagged) => flagged.id === job.id),
    ),
  ];
  return { jobsError, flaggedJobs, visibleJobs };
}

/**
 * The worker trigger's health and the recent runs. Both are diagnostics: null
 * when one cannot be read.
 */
export async function getJobDiagnostics(db: Pick<CommandDb, "rpc">) {
  const [healthResult, runsResult] = await Promise.all([
    db.rpc("job_dispatch_health", { p_since_last_watchdog: false }),
    db.rpc("job_worker_recent_runs", { p_limit: WORKER_RUNS_PAGE_LIMIT }),
  ]);
  const health = healthResult.error
    ? null
    : parseJobDispatchHealth(healthResult.data);
  const runs: WorkerRun[] | null = runsResult.error
    ? null
    : (runsResult.data ?? []);
  return { health, runs };
}

/** Everything the jobs page loads. */
export async function getJobsPage(db: Reader) {
  const [jobs, diagnostics] = await Promise.all([
    getVisibleJobs(db),
    getJobDiagnostics(db),
  ]);
  return { ...jobs, ...diagnostics };
}

type JobActionState = {
  status: string;
  last_error_code: string | null;
  cc_review_required: boolean;
};

/** The buttons the page offers on a job's row. */
export function jobActions(job: JobActionState) {
  const awaitingReconciliation = job.last_error_code === "NEEDS_RECONCILIATION";
  return {
    resolveCcReview: job.cc_review_required,
    reconcileDelivery: awaitingReconciliation,
    retry:
      !awaitingReconciliation &&
      (["failed", "dead"].includes(job.status) ||
        (job.status === "pending" &&
          isEmailDeferralCode(job.last_error_code))),
  };
}

/** One job's state, for checking that the page would offer an action on it. */
export async function getJobActionState(
  db: Pick<CommandDb, "from">,
  jobId: string,
) {
  const { data } = await db
    .from("jobs")
    .select("id,status,last_error_code,cc_review_required")
    .eq("id", jobId)
    .maybeSingle();
  return data ?? null;
}
