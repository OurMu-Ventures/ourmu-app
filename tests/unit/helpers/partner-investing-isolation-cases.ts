import {
  OTHER_MARKER,
  OTHER_PARTNER_ID,
  PARTNER_ID,
  type IsolationCase,
} from "./mcp-partner-isolation";

// Isolation cases for the partner read tools of the partner-investing area,
// added to `cases` in tests/unit/mcp-partner-isolation.test.ts.

// The same id that file looks for in the caller's own answers.
const OWN_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const OPEN_CYCLE = "33333333-3333-4333-8333-333333333333";
const DRAFT_CYCLE = "55555555-5555-4555-8555-555555555555";
const OWN_INVESTMENT = "66666666-6666-4666-8666-666666666666";
const OTHER_INVESTMENT = "77777777-7777-4777-8777-777777777777";

const accounts = [
  {
    id: OWN_ID,
    investor_id: PARTNER_ID,
    name: "Main Account",
    is_default: true,
    archived_at: null,
  },
  {
    id: OTHER_ID,
    investor_id: OTHER_PARTNER_ID,
    name: OTHER_MARKER,
    is_default: true,
    archived_at: null,
  },
];

function investment(
  id: string,
  investorId: string,
  accountId: string,
  alias: string | null,
  status = "active",
) {
  return {
    id,
    investor_id: investorId,
    account_id: accountId,
    alias,
    status,
    record_origin: "portal",
    import_batch_id: null,
    principal_ugx: 1_000_000,
    projected_return_bps: 3000,
    projected_return_ugx: 300_000,
    projected_value_ugx: 1_300_000,
    maturity_date: "2099-10-31",
    requested_at: "2026-05-02T09:00:00Z",
    payout_basis: "projected",
    reported_return_ugx: null,
    reported_payout_ugx: null,
    offline_settlement_id: null,
    investment_cycles: {
      name: "May 2026",
      opens_at: "2026-05-01T00:00:00Z",
      closes_at: "2026-05-31T00:00:00Z",
      actual_return_bps: null,
      legacy_settlement: false,
    },
    investment_agreements: [],
    bank_receipts: [],
    investment_receipts: null,
    maturity_instructions: null,
  };
}

// The other partner's placement is filed under the caller's own account id
// as well: only the owner filter keeps it out.
const investments = [
  investment(OWN_INVESTMENT, PARTNER_ID, OWN_ID, "Own placement"),
  investment(OTHER_INVESTMENT, OTHER_PARTNER_ID, OTHER_ID, OTHER_MARKER),
  investment(
    "88888888-8888-4888-8888-888888888888",
    OTHER_PARTNER_ID,
    OWN_ID,
    OTHER_MARKER,
  ),
];

// Cycles and bank details are the same for everyone. The marked rows are the
// ones nobody may be shown: a cycle that is not open, details not in use.
const cycles = [
  {
    id: OPEN_CYCLE,
    name: "December 2026",
    status: "open",
    record_origin: "portal",
    opens_at: "2020-01-01T00:00:00Z",
    closes_at: "2099-01-01T00:00:00Z",
    projected_return_bps: 2500,
    maturity_date: "2099-06-30",
    agreement_version_id: OWN_ID,
    agreement_versions: {
      id: OWN_ID,
      title: "Participation agreement",
      version: "3",
      content_hash: "a".repeat(64),
    },
  },
  {
    id: DRAFT_CYCLE,
    name: OTHER_MARKER,
    status: "draft",
    record_origin: "portal",
    opens_at: "2020-01-01T00:00:00Z",
    closes_at: "2099-01-01T00:00:00Z",
    projected_return_bps: 9900,
    maturity_date: "2099-06-30",
    agreement_version_id: OTHER_ID,
    agreement_versions: null,
  },
];

const kin = [
  { id: OWN_ID, user_id: PARTNER_ID },
  { id: OTHER_ID, user_id: OTHER_PARTNER_ID, legal_name: OTHER_MARKER },
];

function reservation(id: string, investorId: string, alias: string | null) {
  return investment(
    id,
    investorId,
    investorId === PARTNER_ID ? OWN_ID : OTHER_ID,
    alias,
    "reserved",
  );
}

function slip(id: string, investmentId: string, investorId: string) {
  const other = investorId !== PARTNER_ID;
  return {
    id,
    investment_id: investmentId,
    investor_id: investorId,
    path: other ? `${OTHER_MARKER}/${id}` : `own/${id}`,
    mime: other ? OTHER_MARKER : "image/png",
    bytes: 1024,
    state: "ready",
    created_at: "2026-12-01T00:00:00Z",
    expires_at: "2099-01-01T00:00:00Z",
  };
}

const slipTables = {
  investments: [
    reservation(OWN_INVESTMENT, PARTNER_ID, null),
    reservation(OTHER_INVESTMENT, OTHER_PARTNER_ID, OTHER_MARKER),
  ],
  deposit_slips: [
    slip(OWN_ID, OWN_INVESTMENT, PARTNER_ID),
    slip(OTHER_ID, OTHER_INVESTMENT, OTHER_PARTNER_ID),
  ],
};

function pdf(id: string, investorId: string) {
  return {
    id,
    investor_id: investorId,
    pdf_status: "ready",
    pdf_path:
      investorId === PARTNER_ID ? `own/${id}.pdf` : `${OTHER_MARKER}/${id}.pdf`,
  };
}

export const partnerInvestingIsolationCases: IsolationCase[] = [
  {
    tool: "partner_get_portfolio",
    tables: {
      investment_accounts: accounts,
      investments,
      investment_cycles: cycles,
      next_of_kin: kin,
    },
    inputs: [{}, { accountId: OWN_ID }, { accountId: OTHER_ID }],
  },
  {
    tool: "partner_list_investments",
    tables: { investment_accounts: accounts, investments },
    inputs: [
      {},
      { accountId: OWN_ID, includePast: false },
      { accountId: OTHER_ID },
    ],
  },
  {
    tool: "partner_get_investment",
    tables: {
      investment_accounts: accounts,
      investments,
      investment_account_moves: [
        {
          id: OWN_ID,
          investment_id: OWN_INVESTMENT,
          investor_id: PARTNER_ID,
          from_account_id: OWN_ID,
          to_account_id: OWN_ID,
          moved_at: "2026-06-01T00:00:00Z",
        },
        {
          id: OTHER_ID,
          investment_id: OWN_INVESTMENT,
          investor_id: OTHER_PARTNER_ID,
          from_account_id: OTHER_ID,
          to_account_id: OTHER_ID,
          moved_at: OTHER_MARKER,
        },
      ],
    },
    inputs: [
      { investmentId: OWN_INVESTMENT },
      { investmentId: OTHER_INVESTMENT },
    ],
  },
  {
    tool: "partner_get_investment_opportunity",
    tables: {
      investment_accounts: accounts,
      investment_cycles: cycles,
      next_of_kin: kin,
      bank_instructions: [
        {
          is_active: true,
          bank_name: "Example Bank",
          account_name: "OURMU",
          account_number: "100200300",
          branch: "Kampala",
          instructions: null,
        },
        {
          is_active: false,
          bank_name: OTHER_MARKER,
          account_name: OTHER_MARKER,
          account_number: "999",
          branch: null,
          instructions: null,
        },
      ],
    },
    inputs: [{ accountId: OWN_ID }, {}, { accountId: OTHER_ID }],
  },
  {
    // Agreement texts are the same for everyone, but only published ones,
    // and a cycle's rate only for a cycle that uses that text.
    tool: "partner_get_participation_agreement",
    tables: {
      agreement_versions: [
        {
          id: OWN_ID,
          title: "Participation agreement",
          version: "3",
          template_markdown: "# Agreement",
          is_legally_approved: true,
          published_at: "2026-01-01T00:00:00Z",
        },
        {
          id: OTHER_ID,
          title: OTHER_MARKER,
          version: "4",
          template_markdown: OTHER_MARKER,
          is_legally_approved: false,
          published_at: null,
        },
      ],
      investment_cycles: cycles,
    },
    inputs: [
      { agreementVersionId: OWN_ID },
      { agreementVersionId: OWN_ID, cycleId: OPEN_CYCLE },
      { agreementVersionId: OWN_ID, cycleId: DRAFT_CYCLE },
      { agreementVersionId: OTHER_ID },
      { agreementVersionId: OTHER_ID, cycleId: DRAFT_CYCLE },
    ],
  },
  {
    tool: "partner_get_agreement_document",
    tables: {
      investment_agreements: [
        pdf(OWN_ID, PARTNER_ID),
        pdf(OTHER_ID, OTHER_PARTNER_ID),
      ],
    },
    inputs: [{ agreementId: OWN_ID }, { agreementId: OTHER_ID }],
  },
  {
    tool: "partner_get_receipt_document",
    tables: {
      investment_receipts: [
        pdf(OWN_ID, PARTNER_ID),
        pdf(OTHER_ID, OTHER_PARTNER_ID),
      ],
    },
    inputs: [{ receiptId: OWN_ID }, { receiptId: OTHER_ID }],
  },
  {
    tool: "partner_list_deposit_slips",
    tables: slipTables,
    inputs: [
      { investmentId: OWN_INVESTMENT },
      { investmentId: OTHER_INVESTMENT },
    ],
  },
  {
    tool: "partner_view_deposit_slip",
    tables: slipTables,
    inputs: [
      { investmentId: OWN_INVESTMENT, slipId: OWN_ID },
      { investmentId: OWN_INVESTMENT, slipId: OTHER_ID },
      { investmentId: OTHER_INVESTMENT, slipId: OTHER_ID },
    ],
  },
];
