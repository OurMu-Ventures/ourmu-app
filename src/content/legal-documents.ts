import { LEGAL_CONTENT_VERSION } from "@/content/legal";

// The portal's three public legal pages as plain text, for readers that
// cannot open a page (the MCP tool partner_legal_documents_get). The pages
// under src/app/(public) remain the published wording;
// tests/unit/legal-documents.test.tsx renders each page and fails if this
// text and the page ever differ, so edit both together.

export type LegalDocument = {
  slug: "privacy" | "terms" | "risk-disclosure";
  title: string;
  /** The page's path on the portal. */
  path: string;
  sections: { heading: string | null; paragraphs: string[] }[];
};

export const LEGAL_DOCUMENTS: LegalDocument[] = [
  {
    slug: "privacy",
    title: "Privacy policy",
    path: "/privacy",
    sections: [
      {
        heading: "Who controls your information",
        paragraphs: [
          "OURMU Ventures Ltd is responsible for personal information collected through this portal. Official company information can be verified using the Uganda Registration Services Bureau registry. Privacy requests and complaints may be sent to community@ourmu.org.",
        ],
      },
      {
        heading: "Information we collect",
        paragraphs: [
          "We collect identification and contact information, including legal name, primary and additional verified emails, phone, date of birth, address, district, country, and National Identification Number; application and offline KYC results; beneficiary and estate-contact details; investment requests and agreements; bank-transfer verification records; closure requests; communications; and limited security information such as timestamps, request identifiers, user agent, and protected IP fingerprints.",
          "This version of the portal does not collect card or mobile-money credentials, KYC images, or identity-document scans.",
        ],
      },
      {
        heading: "Why we process it",
        paragraphs: [
          "We use personal information to issue invitations, assess applications, record identity verification, secure accounts, administer private investment-club participation, verify bank transfers, create agreements, communicate about Projects, meet legal and record-keeping obligations, investigate fraud or security events, and resolve closure or privacy requests. Processing may rely on consent, pre-contract steps, contract performance, or compliance with legal obligations.",
        ],
      },
      {
        heading: "Sharing and international processing",
        paragraphs: [
          "Information may be accessed by authorised OURMU personnel and vetted providers supporting authentication, hosting, database storage, document generation, and email. It may also be disclosed to advisers, auditors, banks, regulators, or law-enforcement bodies where authorised or required. Where information is processed outside Uganda, OURMU will use an applicable lawful safeguard or obtain required consent.",
        ],
      },
      {
        heading: "Security",
        paragraphs: [
          "NIN values are encrypted separately from ordinary profile data. Normal screens show only a mask. Protected reveals require recent reauthentication and create an audit event. Additional controls include administrator MFA, private document storage, row-level database policies, restricted administrative access, single-use email verification links, login throttling, and append-only audit records. Routine account notices are delivered to the primary address and all verified additional emails.",
        ],
      },
      {
        heading: "Retention",
        paragraphs: [
          "Approved Member profiles, KYC decisions, investments, bank-transfer confirmations, agreements, beneficiary nominations, closure records, and audit history are normally retained for five years after the latest of the final transaction, termination of the relationship, or resolution of a dispute or investigation. Records may be retained longer where required by law, a court, a regulator, taxation requirements, or an unresolved claim.",
          "Unnecessary rejected or abandoned application information is scheduled for deletion or anonymisation after 30 days unless law requires longer retention. Closing an account disables access but does not erase records OURMU must lawfully retain.",
        ],
      },
      {
        heading: "Your rights and complaints",
        paragraphs: [
          "Subject to applicable law, you may request confirmation of whether OURMU holds your data, access, correction, or cessation of certain processing. You may object to direct marketing and complain to OURMU or Uganda's Personal Data Protection Office. OURMU may require proof of identity before releasing protected information.",
        ],
      },
    ],
  },
  {
    slug: "terms",
    title: "Portal terms",
    path: "/terms",
    sections: [
      {
        heading: null,
        paragraphs: [
          "Compliance notice: These owner-approved terms remain subject to legal review before broader enrolment.",
          "The portal is a record-keeping and communication service for invited, approved members of a private investment-club arrangement administered by OURMU Ventures Ltd. It is not a payment processor and does not itself receive, transmit, or custody money. Project Units are not shares in OURMU Ventures Ltd and do not grant authority to bind the company.",
        ],
      },
      {
        heading: "Authorized use",
        paragraphs: [
          "Keep magic links private, maintain accurate profile information, and report suspected unauthorized access. Investment requests remain subject to capacity, bank verification, and the applicable approved agreement.",
        ],
      },
      {
        heading: "Electronic records",
        paragraphs: [
          "Submitting an investment request records acceptance of the identified agreement, Privacy Policy, and Risk Disclosure versions, together with the content hash, time, and limited security context. Electronic acceptance is intended to be legally binding.",
        ],
      },
      {
        heading: "Beneficiary and estate contact",
        paragraphs: [
          "A nominated next of kin is the intended beneficiary and estate contact for amounts payable after death. Release remains subject to proof of authority, succession law, valid estate documents, and lawful court orders.",
        ],
      },
      {
        heading: "Complaints and governing law",
        paragraphs: [
          "Send complaints to community@ourmu.org. OURMU will provide a substantive response within 10 business days or explain why more time is reasonably required. These terms are governed by Ugandan law, and unresolved disputes may be brought before a court of competent jurisdiction in Uganda.",
        ],
      },
    ],
  },
  {
    slug: "risk-disclosure",
    title: "Investment risk disclosure",
    path: "/risk-disclosure",
    sections: [
      {
        heading: "Projected return",
        paragraphs: [
          "The projected return shown for each cycle is an estimate. Actual return may be lower, including zero. Past Project performance does not guarantee future performance.",
        ],
      },
      {
        heading: "Principal guarantee and counterparty risk",
        paragraphs: [
          "OURMU Ventures Ltd contractually guarantees repayment of activated principal on the fixed maturity date. This is not a bank deposit, insurance policy, or government-backed protection. The guarantee depends on OURMU's ability to perform and may require enforcement through the courts of Uganda if OURMU defaults.",
        ],
      },
      {
        heading: "Illiquidity and concentration",
        paragraphs: [
          "Activated Project Units cannot ordinarily be withdrawn or transferred before maturity, and there is no public or secondary market. Each Unit is concentrated in a particular farming cycle and is not a diversified portfolio.",
        ],
      },
      {
        heading: "Aquaculture and commercial risks",
        paragraphs: [
          "Operations may be affected by fish mortality, disease, feed supply and cost, water quality, adverse weather, flooding, drought, theft, biosecurity events, equipment failure, and farm-management problems. Suppliers, farmers, transporters, buyers, and off-takers may fail to perform. Harvest volumes, demand, and sale prices may differ from forecasts.",
        ],
      },
      {
        heading: "Legal, tax, and technology risks",
        paragraphs: [
          "Changes in laws, permits, taxation, or regulatory treatment may affect Project operations or amounts payable. Banking, portal, or communications failures may delay confirmations or information. Members remain responsible for personal tax obligations, subject to statutory deductions or reporting by OURMU.",
        ],
      },
      {
        heading: "Independent consideration",
        paragraphs: [
          "Participate only with money you can commit for the entire Project period. Review the applicable agreement and consider obtaining independent legal, tax, or financial advice before requesting Units.",
        ],
      },
    ],
  },
];

/** The documents with the version every page shows. */
export function legalDocuments() {
  return { version: LEGAL_CONTENT_VERSION, documents: LEGAL_DOCUMENTS };
}
