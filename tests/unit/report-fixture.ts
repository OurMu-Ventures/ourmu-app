import type { ReportRows } from "@/lib/report-metrics";

// October 2026 seen from every angle the report has to get right: an
// imported placement with no activation time, an unaccepted import, an
// imported partner without a portal account, a linked imported partner, an
// offline reinvestment, cash received and activated in different months,
// an account closed mid-October, and partners from an import that is still
// staged.
const investment = (
  id: string,
  row: Partial<ReportRows["investments"][number]>,
): ReportRows["investments"][number] => ({
  id,
  cycle_id: "october",
  investor_id: null,
  legacy_partner_id: null,
  principal_ugx: 0,
  activated_at: null,
  requested_at: "2026-01-01T00:00:00Z",
  matured_at: null,
  maturity_date: "2027-03-31",
  status: "active",
  record_origin: "portal",
  investment_cycles: { name: "October" },
  import_batches: null,
  ...row,
});

export const reportRows: ReportRows = {
  profiles: [
    {
      id: "a",
      legal_name: "Ada",
      created_at: "2026-09-01T08:00:00Z",
      updated_at: "2026-09-01T08:00:00Z",
      access_status: "active",
      import_batch_id: "batch1",
      import_batches: { status: "accepted" },
    },
    {
      id: "b",
      legal_name: "Ben",
      created_at: "2026-10-03T08:00:00Z",
      updated_at: "2026-10-03T08:00:00Z",
      access_status: "active",
      import_batch_id: null,
      import_batches: null,
    },
    {
      id: "c",
      legal_name: "Closed",
      created_at: "2026-08-01T08:00:00Z",
      updated_at: "2026-12-01T08:00:00Z",
      access_status: "closed",
      import_batch_id: null,
      import_batches: null,
    },
    {
      id: "d",
      legal_name: "Dee",
      created_at: "2026-08-01T08:00:00Z",
      updated_at: "2026-08-01T08:00:00Z",
      access_status: "active",
      import_batch_id: null,
      import_batches: null,
    },
    // Created when an import was staged; not a partner until it is accepted.
    {
      id: "s",
      legal_name: "Staged Profile",
      created_at: "2026-08-01T08:00:00Z",
      updated_at: "2026-08-01T08:00:00Z",
      access_status: "disabled",
      import_batch_id: "batch2",
      import_batches: { status: "staged" },
    },
  ],
  closures: [
    // Closed on 15 October, so still a partner at the end of September.
    { id: "x1", user_id: "c", resolved_at: "2026-10-15T09:00:00Z" },
  ],
  identities: [
    {
      id: "l1",
      profile_id: null,
      canonical_name: "Legacy One",
      import_batches: { status: "accepted" },
    },
    {
      id: "l2",
      profile_id: "a",
      canonical_name: "Ada (imported)",
      import_batches: { status: "accepted" },
    },
    {
      id: "l3",
      profile_id: null,
      canonical_name: "Staged Partner",
      import_batches: { status: "staged" },
    },
  ],
  investments: [
    investment("i1", {
      investor_id: "a",
      principal_ugx: 1_000_000,
      activated_at: "2026-09-10T09:00:00Z",
      matured_at: "2026-10-20T00:00:00Z",
      status: "matured",
      cycle_id: "september",
      investment_cycles: { name: "September" },
    }),
    investment("i2", {
      investor_id: "b",
      principal_ugx: 2_000_000,
      activated_at: "2026-10-05T08:00:00Z",
    }),
    investment("i3", {
      investor_id: "a",
      principal_ugx: 500_000,
      activated_at: "2026-10-20T10:00:00Z",
    }),
    investment("i4", {
      legacy_partner_id: "l1",
      principal_ugx: 3_000_000,
      requested_at: "2026-07-01T00:00:00+03:00",
      record_origin: "legacy_import",
      import_batches: { status: "accepted" },
      cycle_id: "july",
      investment_cycles: { name: "July" },
    }),
    investment("i5", {
      legacy_partner_id: "l1",
      principal_ugx: 9_999_999,
      requested_at: "2026-10-10T00:00:00+03:00",
      record_origin: "legacy_import",
      import_batches: { status: "staged" },
    }),
    investment("i6", {
      legacy_partner_id: "l2",
      principal_ugx: 800_000,
      requested_at: "2026-06-01T00:00:00+03:00",
      maturity_date: "2026-09-30",
      status: "matured",
      record_origin: "legacy_import",
      import_batches: { status: "accepted" },
      cycle_id: "june",
      investment_cycles: { name: "June" },
    }),
    investment("i7", {
      legacy_partner_id: "l1",
      principal_ugx: 1_500_000,
      activated_at: "2026-10-25T12:00:00Z",
      record_origin: "hybrid",
    }),
    investment("i8", {
      investor_id: "b",
      principal_ugx: 400_000,
      activated_at: "2026-11-02T08:00:00Z",
      cycle_id: "november",
      investment_cycles: { name: "November" },
    }),
    investment("i9", {
      investor_id: "a",
      principal_ugx: 250_000,
      activated_at: "2026-10-12T08:00:00Z",
    }),
  ],
  receipts: [
    {
      id: "r1",
      investment_id: "i1",
      bank_reference: "REF1",
      received_amount_ugx: 1_000_000,
      received_date: "2026-09-10",
    },
    {
      id: "r2",
      investment_id: "i2",
      bank_reference: "REF2",
      received_amount_ugx: 2_000_000,
      received_date: "2026-09-30",
    },
    {
      id: "r8",
      investment_id: "i8",
      bank_reference: "REF8",
      received_amount_ugx: 400_000,
      received_date: "2026-10-31",
    },
    {
      id: "r9",
      investment_id: "i9",
      bank_reference: "REF9",
      received_amount_ugx: 250_000,
      received_date: "2026-10-12",
    },
  ],
  settlements: [
    {
      id: "s1",
      investor_id: "a",
      choice: "withdraw_roi_reinvest_principal",
      actual_payout_ugx: 800_000,
      actual_reinvest_ugx: 500_000,
      fulfilled_at: "2026-10-20T10:00:00Z",
    },
    {
      id: "s2",
      investor_id: "a",
      choice: "withdraw_all",
      actual_payout_ugx: 200_000,
      actual_reinvest_ugx: null,
      fulfilled_at: "2026-10-21T10:00:00Z",
    },
  ],
  offline: [
    {
      id: "o1",
      legacy_partner_id: "l1",
      amount_ugx: 1_500_000,
      fulfilled_at: "2026-10-25T12:00:00Z",
    },
  ],
  applications: [
    {
      id: "p1",
      legal_name: "Eve",
      status: "submitted",
      created_at: "2026-10-02T08:00:00Z",
    },
    // 23:59:59 on 31 October in Kampala, then midnight on 1 November.
    {
      id: "p2",
      legal_name: "=Fay",
      status: "approved",
      created_at: "2026-10-31T20:59:59Z",
    },
    {
      id: "p3",
      legal_name: "Gus",
      status: "submitted",
      created_at: "2026-10-31T21:00:00Z",
    },
  ],
};
