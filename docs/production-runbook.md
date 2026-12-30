# Production runbook

1. Create a fresh Supabase project in the approved organization and data region.
2. Link with `supabase link --project-ref …`; review `supabase db diff --linked`.
3. After local reset/tests, run `supabase db push --dry-run`, then manually `supabase db push`.
4. Keep unrestricted Auth sign-up and anonymous sign-in disabled. Leave the email provider enabled for existing-user magic links and add only exact approved callback URLs.
5. Use Resend for both Supabase Auth SMTP and application transactional mail. Verify the dedicated `auth.ourmu.org` domain in Resend before changing either production sender. Keep `ALLOW_MANUAL_TEST_LINKS=false` outside a controlled emergency rollback.
6. Verify the migrated Storage bucket is private, then bootstrap the administrator.
7. Create one Vercel project and set environment variables only through Vercel.
8. Configure backup, cron, and release-gate values in the private `OurMu-Ventures/ourmu-ops` repository; complete acceptance before domain change.

Vercel needs `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `IDENTITY_MASTER_KEY_BASE64`, `CRON_SECRET`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `ALLOW_MANUAL_TEST_LINKS`, `LEGAL_PRIVACY_VERSION`, and `AGREEMENT_PLACEHOLDER_BLOCK`. Vercel also needs `JOB_TRIGGER_SECRET` in the Production environment only; it must equal the Vault secret `ourmu_job_trigger_secret` (see Job dispatcher below).

The private `OurMu-Ventures/ourmu-ops` repository needs secrets `PROD_DATABASE_URL`, `AGE_RESTORE_IDENTITY`, `CRON_SECRET`, `TEMP_DEPLOYMENT_URL`, and `LEGAL_AGREEMENT_SHA256`; variable `AGE_RECIPIENT`; and the release variables documented alongside its private workflows. Production workflows and their configuration do not belong in this public application repository. `TEMP_DEPLOYMENT_URL` must hold exactly `https://partners.ourmu.org`, the canonical production URL, never a generated `*.vercel.app` deployment URL: that runs a stale build, may sit behind Deployment Protection, and can be deleted by retention. The workflows append `/api/cron/jobs` and `/api/cron/maintenance`. Keep the name until the job dispatcher's rollback window has passed, because the previous workflows read it.

Operationally verify health, the Admin → Jobs worker trigger panel, maintenance, dead jobs, daily encrypted artifacts, monthly restore, Supabase advisors, and critical dependency audit. Supabase Free is acceptable only for the controlled invite-only pilot with these compensating backups. Upgrade before open enrollment, payment/payout work, or when automatic backups/support become required.

## Resend email cutover and operations

Use separate, sending-only Resend API keys for the two production paths:

- `ourmu-supabase-auth`: Supabase SMTP password only.
- `ourmu-app-transactional`: Vercel `RESEND_API_KEY` only.

Never place either key in the repository, shell history, tickets, or logs. Set
`RESEND_FROM_EMAIL` to `OURMU <no-reply@auth.ourmu.org>` and retain
`community@ourmu.org` as the reply-to/support address.

Before cutover, add `auth.ourmu.org` in Resend and publish the exact DNS records
Resend supplies. Do not alter the root `ourmu.org` SPF record to guess or merge
values; the dedicated subdomain must have its own Resend-provided SPF, DKIM, MX,
and return-path records. Proceed only after Resend reports SPF and DKIM verified.
Keep link tracking disabled for authentication mail.

Configure the production Supabase project (`<prod-project-ref>`) Auth SMTP with
sender `OURMU`, sender
address `no-reply@auth.ourmu.org`, host `smtp.resend.com`, port `465`, username
`resend`, and the dedicated Auth key as password. Preserve the 60-second
per-address frequency and 3600-second OTP expiry. Configure Vercel production
with the separate application key, the sender above, and
`ALLOW_MANUAL_TEST_LINKS=false`; redeploy so the new environment values apply.

Acceptance requires one magic-link request each to `tester-1@example.com`
and `tester-2@example.com`, plus one representative application transactional
message. For each, confirm Supabase `/otp` returns 200 without an SMTP error,
Resend reports `delivered` (not only `sent`), the message arrives, SPF/DKIM/DMARC
pass in received headers, and the magic link completes at
`partners.ourmu.org/auth/confirm`. Use a Resend test address to confirm a safe
intentional failure is visible. Monitor deliveries, bounces, complaints, and
suppressions for 24 hours before revoking the former provider credentials.

For rollback, restore the previous Supabase SMTP configuration and previous
Vercel email variables from the secret manager, then redeploy. Do not change the
authentication flow or commit credential values. Rotate either Resend key by
creating its replacement, updating only its assigned consumer, verifying a
delivery, and then revoking the old key.

The canonical pilot URL is `https://partners.ourmu.org`. Keep the legacy `https://ourmu-app.vercel.app/auth/confirm` callback temporarily as a rollback route until acceptance is signed off.

### Magic-link confirmation rollout

The native Supabase Magic Link email must use the versioned HTML in
`supabase/templates/magic-link.html`. Its button opens `/auth/start` with the
TokenHash in the URL fragment. Loading the page does not verify the token;
the partner selects **Continue securely**, and the browser sends the token in
an HTTPS POST to `/auth/confirm`. This flow does not require the PKCE verifier
cookie from the browser that requested the email. Ordinary HTTP link scanners
cannot read the fragment or consume the token by fetching the landing page.

Deploy the app first: this release also fixes the confirmation page staying on
its server-rendered loading state during hydration.

Merging or deploying the Next.js app does **not** update hosted Supabase email
templates. Complete this separate rollout after deploying the application:

1. Save the current hosted **Magic Link** subject and HTML for rollback.
2. In the production Supabase project, open **Authentication → Emails → Magic
   Link**. Replace the HTML with the complete contents of
   `supabase/templates/magic-link.html`. Keep the subject
   `Your Ourmu Ventures sign-in link` and save.
3. Keep the hosted Site URL at `https://partners.ourmu.org` and keep the approved
   `/auth/confirm` callback URLs. Preserve SMTP credentials, signup restrictions,
   rate limits, and the 3600-second OTP expiry. Do not run `supabase config push`
   to apply this change: `config.toml` contains local development settings,
   including a localhost Site URL.
4. Request one fresh link for an approved test account. Verify delivery and that
   the email button targets `/auth/start#token_hash=...&type=email&redirect_to=...`.
   Do not put the actual URL or token in logs, screenshots, or tickets. Previously
   sent emails retain their old links; use only the newest email.
5. Open it in a different browser or private window. Confirm the page shows
   **Continue securely**, removes the fragment from the address bar, and does
   not sign in until the button is selected. Continue and verify the dashboard
   and a successful sign-in record. Check an expired or used link in a signed-out
   browser shows **Email me a fresh link**. A repeated click in an already
   authenticated browser should reopen the portal.
6. On a phone, open `/privacy` and confirm **Partner login** opens `/login`.
   Repeat the fresh-email test for the affected partner after the controlled
   test passes.

For template rollback, restore only the saved Magic Link subject and HTML in
Supabase. Keep the compatible `/auth/start` and `/auth/confirm` routes available
for already-issued links. Automated browser tests verify the email link format,
user-initiated POST, and error recovery with a synthetic token; they do not send
real email or prove live delivery or token redemption.

### Application identity RPC rollout

Apply `20261005110403_fix_application_identity_api.sql` before deploying the
application actions that call `submit_partner_application` and
`review_partner_application`. Both RPCs run with the caller's privileges and
are executable only by `service_role`; keep `private` out of the Data API's
exposed schemas. Submission commits the application, encrypted identity and
invitation consumption together. Approval/rejection commits the identity
change and application decision together.

After rollout, submit a controlled test invitation and verify that the
application is visible to administrators, the invitation is consumed once,
and approval links the identity to the partner (or rejection erases the
ciphertext). Invitations from failed submissions remain reusable until their
original expiration, provided they have not been revoked.

## Admin payout destination setup

When completing a maturity instruction, select **Review completion** to see the partner, payout, reinvestment, destination cycle, and external payout reference. Select **Cancel** to return to the form, or **Confirm completion** to submit. If the actual return differs from the amounts already accepted, the form instead offers **Review revised amounts** and **Send revised amounts to partner**. The completion form is hidden while confirmation is pending and returns once the partner confirms. Payout references and verified destinations remain required whenever the actual payout is positive. Completion records an external payment; it does not send money.

Apply `20261015001106_idempotent_maturity_amount_proposals.sql` before deploying this follow-up. Repeated submissions of the same pending return are read-only: they return the pending status without another email or proposal audit event. A genuinely changed return still requires a new proposal and partner confirmation. Sending revised amounts never settles the instruction, including when the partner has confirmed from another tab while the dialog was open; the admin must review completion separately.

Apply migration `20261005134923_admin_maturity_payout_destination.sql` before deploying the admin form. The runtime must have the existing payout encryption master key and Supabase service-role configuration.

For a requested maturity instruction with a withdrawal amount and no saved destination, open Admin → Maturities and expand **Set up a verified payout destination**. Enter the provider and account holder, select the partner’s phone on file for mobile money or enter the verified account reference, choose the offline verification method, and confirm verification. An active administrator with two-factor authentication can save the encrypted destination without partner login.

The action links an immutable destination and records the authenticated administrator in the audit log. It clears only a documented missing-destination setup hold; unrelated or unexplained holds remain for review. It does not change amounts, transfer money, fulfill the instruction, or activate a reinvestment. Follow the normal processing and fulfillment workflow on the scheduled payout date.

## Dobolo activates on choice

Apply `20261226090000_activate_dobolo_on_choice.sql` before deploying the app change. From then on, a partner who chooses Dobolo (reinvest everything) gets an active placement in the same transaction, before the payout date and without an administrator. The audit log records the partner as the actor.

The settlement checks still run. If one fails (cycle full, over the partner limit, below the minimum, agreement changed, partner not verified), nothing is reinvested: the choice stays requested, the partner can still revise it, and Admin → Maturities → Reinvestments shows **Needs resolution** with the reason. Resolve the cause, then use **Begin processing** and **Review completion**; every check runs again.

Paka Paka, full withdrawals and reinvestments created from a standing authorization still need an administrator. Dobolo requests recorded before the migration are not activated by it: process them as before, or ask the partner to choose again.

Run `npm run db:test:dobolo-races` against the local stack to recheck locking after changes to these functions.

## Cycle-wide actual returns

Apply migration `20261014150000_cycle_actual_returns.sql` before deploying the admin form, then regenerate types. The migration is additive: projected fields stay unchanged, every existing cycle starts without an actual return, and cycles that already had a fulfilled instruction or a proposed per-investment ROI are flagged `legacy_settlement` so they finish on the old per-investment workflow.

An active administrator with two-factor authentication records the rate under Admin → Cycles → **Actual return**: enter a percentage (0% to 1,000%, two decimals), review the preview of affected investments, principal, actual profit, total value and difference from projection, confirm, and save. Partners see the rate immediately; before maturity it is labelled as revisable. It locks when the maturity date begins in Africa/Kampala. A cycle that reaches maturity without a rate accepts exactly one late entry, provided no investment in it has been settled. Each save is audited (`cycle.actual_return_recorded`) with the administrator, previous and new rate, and affected totals.

Recording a rate never matures investments or triggers payments; payouts still follow the 15th of the month after maturity. While a rate is missing, fulfillment and automatic reinvestment instruction creation are blocked (`run_maintenance` reports `awaiting_actual_return`), and an **Actual return required** banner appears on Admin → Overview and Cycles from the day before maturity.

Weekly, and before each month end, check upcoming cycles that are missing a rate:

```sql
select c.name, c.maturity_date, c.status,
  public.maturity_payout_date(c.maturity_date) as payout_date,
  count(i.id) filter (where i.status in ('active', 'matured') and i.payout_basis <> 'reported_paid') as open_investments
from public.investment_cycles c
left join public.investments i on i.cycle_id = c.id
where c.actual_return_bps is null
  and not c.legacy_settlement
  and c.status <> 'draft'
  and c.maturity_date <= (now() at time zone 'Africa/Kampala')::date + 14
group by c.id
order by c.maturity_date;
```

Any row with open investments needs a rate before its payout date. Run `npm run db:test:actual-return-races` against the local stack to recheck save and fulfillment locking after changes to these functions.

## Date-only investment activation

Apply `20261017145052_date_only_investment_activation.sql` before deploying the date-only admin form. The RPC keeps its existing signature and supports older callers that still supply a verified timestamp, so the migration can precede the app deployment.

Admins enter the actual payment received date using Uganda’s calendar date. New clients omit the optional payment timestamp. The bank receipt stores the verified date and leaves `received_at` null; the investment and audit retain the actual system activation timestamp. No synthetic payment time is recorded.

For automatic-cycle reservations, a payment may occur on the same Uganda date as the reservation, regardless of its time. Future dates are rejected. An earlier calendar date is rejected unless the administrator gives a reason (see below). A payment date must intersect exactly one portal cycle and match the reservation’s cycle. Midnight closes are exclusive; end-of-day closes include that date. If two cycles intersect the same day, staff must reconcile the boundaries; the system never guesses or moves the investment. Amount, administrator two-factor authentication, capacity, partner limits, cancellation and duplicate-payment checks remain enforced.

### Paid before reserving

A partner sometimes transfers the money first and reserves afterwards. Apply `20261230160000_activate_paid_before_reservation.sql` before the app release; it adds an optional last argument, so the previous app keeps working. When the payment date is before the reservation date, the activation form (and `paidBeforeReason` on `admin_activate_investment`) asks why the payment belongs to the reservation. Always enter the real payment date. The audit event stores `paid_before_reservation`, `reservation_date` and `paid_before_reason`; the receipt shows the real payment date and the partner keeps the agreement they accepted online. Every other check still applies, including that the payment date falls inside the reservation's own cycle. Admin → Deposits still refuses a reservation made after the payment.

Existing timestamp-based receipt and audit data is unchanged. Deployment rollback can restore the previous app while keeping this backward-compatible migration in place.

## Stale maturity confirmation retirement

`20261103030635_retire_stale_maturity_confirmation_jobs.sql` and the application can deploy in either order. On apply, the migration retires maturity choice confirmations that are already stale and audits each one. `docs/queue-worker.md` lists what it changes and how to find the retired jobs.

## Job dispatcher (Supabase Cron)

A Supabase Cron job dispatches the job worker within about two minutes of work becoming due, a daily Vercel Cron runs maintenance, and the ourmu-ops workflows become an hourly watchdog and a late maintenance fallback. `docs/queue-worker.md` has the full production setup, verification, rollback, troubleshooting and free-tier figures. In order:

1. Merge #127 (stale maturity confirmation retirement) first, with a merge commit, not a squash: the dispatcher change is stacked on it. Its migration and its app deploy in either order. Then set the dispatcher pull request's base branch to `main` and check that it shows only its own commits: GitHub keeps merged branches here, so it does not retarget the pull request on its own.
2. Apply `20261103073957_job_dispatcher.sql` with `supabase db push --dry-run`, then `supabase db push`, before the dispatcher's app deploys. Unlike the previous section, this order matters: the new worker calls `public.job_queue_snapshot` and answers 503 until the migration exists. The migration schedules nothing and writes no secrets, so it is inert until step 5.
3. Merge the dispatcher change. Vercel deploys it and registers the daily `/api/cron/maintenance` cron.
4. Add `JOB_TRIGGER_SECRET` to Vercel for Production only and redeploy; then add the Vault secrets `ourmu_job_worker_url` and `ourmu_job_trigger_secret` in the Supabase dashboard.
5. Run the one-time scheduling SQL in the SQL editor.
6. Prove the delivery path with the owner probe, `select private.dispatch_job_worker(true);`.
7. Review the backlog (`NEEDS_RECONCILIATION` rows and dead jobs from the last 24 hours) in Admin → Jobs.
8. Apply the ourmu-ops watchdog change, then run the watchdog once.

Health fails with `MAINTENANCE_STALE` when maintenance has not completed for 32 hours, which happens only when both the Vercel Cron and the `maintenance.yml` fallback missed a day.

### Firewall

- Attack Mode is one project-wide switch (Firewall → Bot Management) and cannot be scoped to a path. It lets through Vercel's own Cron Jobs, so the daily maintenance run still works, but pg_net and the GitHub watchdog are unrecognized automated clients and may get challenge pages. While it is on, expect `bad_response` or `http_error` outcomes, `DISPATCH_FAILING`, red watchdog runs, and only the daily Vercel Cron draining the queue. Turn it off again as soon as possible.
- During an incident, prefer a WAF custom rule with action Challenge whose condition excludes requests whose path starts with `/api/cron/`. Custom rules are available on all plans; start the rule in Log mode, as Vercel recommends.
- Keep the Bot Protection managed ruleset Off or in Log mode. If it is ever set to Challenge, first add a custom rule with action Bypass for paths starting with `/api/cron/`.
- At setup, check that Attack Mode is off and Bot Protection is Off or Log.

### pg_cron privileges

Never run `grant ... on schema cron to postgres` or `grant ... on all tables in schema cron to postgres`, although Supabase's cron guide suggests them. Supabase already grants `postgres` what the dispatcher needs, and such a self-grant makes every later `create extension ... pg_cron` fail with `dependent privileges exist`. If that happens, run `revoke all on all tables in schema cron from postgres; revoke usage on schema cron from postgres;` as `postgres`, which removes only those self-grants, then retry the create from a new database connection. `docs/queue-worker.md` explains why.

## Changing a projected cycle return

The cycle's projected rate is independent of its actual return at maturity.
Drafts support 25% and 30%, with 30% the default for new cycles. Before using
25%, publish a new version of the agreement approved for the current
`{{PROJECTED_RETURN_RATE}}` field under **Admin → Cycles → Publish agreement**.
The template editor supplies the new wording. Previously published versions
and accepted agreements are immutable.

To correct an already-open, unused cycle, first deploy the application that
renders the rate field and apply the projected cycle returns migration. After
publishing the approved template, have an authorized database operator update
`projected_return_bps` and `agreement_version_id` together in one audited
transaction. Match the cycle ID, its expected old rate and the newly approved
agreement version. Record the previous and new rates and agreement IDs in the
`cycle.updated` audit event. The database rejects a rate change once a placement
or reinvestment instruction targets that cycle. A fresh agreement version
invalidates reservation forms opened under the previous terms.

For the January 2027 correction, the expected old rate is 3000 basis points
and the requested rate is 2500. Verify the cycle and its agreement preview in
the portal after saving, including the projected rate and the posted agreement
version. Existing investment agreements use each placement's stored rate
when rendered to PDF.

### Actual returns and in-person maturity confirmation

New full or partial reinvestment choices open once the source cycle's actual
return is recorded. An existing projection-based request keeps its recorded
destination and still needs confirmation of any revised amount.

For a pending revised **full reinvestment**, an administrator with two-factor
authentication can use **Admin → Maturities → Reinvestments → Record in-person
confirmation** when the partner has confirmed the displayed amount and cycle in
person. Enter the Kampala date, staff witness, and internal evidence reference.
Use a document or record reference rather than copying private evidence into the
form. The audit log records the administrator, amount, cycle, agreement version,
and evidence. This does not replace the destination agreement acceptance or
complete settlement. Afterwards, use **Review completion → Confirm completion**
to create the reinvestment through the normal capacity checks.
