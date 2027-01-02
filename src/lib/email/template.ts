import { ugx } from "@/lib/format";
import {
  MATURITY_CHOICES,
  hasActualReturn,
  maturitySplits,
  type MaturityNoticeInput,
} from "@/lib/maturity";

export type EmailTemplate =
  | "application_invitation"
  | "application_approved"
  | "application_rejected"
  | "reservation_created"
  | "investment_activated"
  | "agreement_ready"
  | "account_email_verification"
  | "primary_email_change_verification"
  | "primary_email_changed"
  | "maturity_notice"
  | "maturity_choice_confirmed"
  | "maturity_action_needed"
  | "maturity_fulfilled"
  | "portal_announcement"
  | "magic_link"
  | "agent_confirmation_code";

const subjects: Record<EmailTemplate, string> = {
  application_invitation: "Your private OURMU application link",
  application_approved: "Your OURMU application has been approved",
  application_rejected: "An update on your OURMU application",
  reservation_created: "Your OURMU investment reservation",
  investment_activated: "Your OURMU investment is active",
  agreement_ready: "Your OURMU agreement is ready",
  account_email_verification: "Verify your additional OURMU email",
  primary_email_change_verification: "Confirm your new OURMU primary email",
  primary_email_changed: "Your OURMU primary email was changed",
  maturity_notice:
    "Your OURMU investment has matured — choose what happens next",
  maturity_choice_confirmed: "Your maturity choice has been recorded",
  maturity_action_needed: "Action needed on your matured investment",
  maturity_fulfilled: "Your maturity instruction has been fulfilled",
  portal_announcement: "The OURMU Partner Portal is live 🐟",
  magic_link: "Your sign-in link",
  agent_confirmation_code: "Your OURMU confirmation code",
};

export type ActivationReceiptInput = {
  accountName?: string;
  partnerName?: string;
  amountUgx?: string;
  receiptNumber?: string;
  isReinvestment?: boolean;
  /** Cycle of the matured investment a reinvestment came from. */
  originalCycleName?: string;
  /**
   * How the matured investment was settled. Present when this email is the
   * partner's only notice of the fulfilment; payoutUgx is empty when the
   * whole value was reinvested.
   */
  settlement?: { returnUgx: string; payoutUgx: string };
  /** The investment's signed agreement: downloadable, or still generating. */
  agreement?: "ready" | "pending";
  /** False when the receipt document is not attached to this email. */
  receiptAttached?: boolean;
  actionUrl?: string;
};

/** The per-action code an AI agent needs before it can make a protected change. */
export type AgentConfirmationInput = {
  /** The one-time code. Appears only in the body, never in the subject. */
  code: string;
  /** Exactly what will change, as shown to the agent. */
  summary: string;
  /** The connected app's name as it registered itself. Untrusted text. */
  clientName: string;
  expiresInMinutes: number;
  /** Where the account holder reviews and removes connected agents. */
  manageUrl: string;
};

export function renderTransactionalEmail(input: {
  template: EmailTemplate;
  actionUrl?: string;
  detail?: string;
  maturityNotice?: MaturityNoticeInput;
  activationReceipt?: ActivationReceiptInput;
  agentConfirmation?: AgentConfirmationInput;
}) {
  if (input.template === "agent_confirmation_code") {
    if (!input.agentConfirmation)
      throw new Error("agent_confirmation_code needs agentConfirmation");
    return renderAgentConfirmationEmail(input.agentConfirmation);
  }
  if (input.template === "portal_announcement") {
    const portalUrl = escapeHtml(
      input.actionUrl ?? "https://partners.ourmu.org",
    );
    const intro =
      "The ninth month of the year has brought us something worth fishing for 😄🎣 — the OurMU Partner Portal is finally live!";
    const invite =
      "The team has been working on this throughout the year, and we’re excited for you to try it out and tell us what works, what doesn’t, and what could be better.";
    const features = [
      "📊 View your current and past investments (2026 only)",
      "💰 Make new investments",
      "🔄 Reinvest your returns or request withdrawals",
    ];
    const featureList = features
      .map((item) => `<li>${escapeHtml(item)}</li>`)
      .join("");
    const html = `<html lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OURMU Partner Portal is live</title></head><body style="margin:0;background:#f4f7f6;padding:24px 12px;font-family:Arial,sans-serif;color:#18332f"><div lang="en" dir="ltr" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px"><p style="margin:0 0 18px;color:#2f766b;font-size:13px;font-weight:700;letter-spacing:.12em">OURMU VENTURES</p><h1 style="margin:0 0 16px;font-size:25px;line-height:1.3">🐟 Attention Partners!</h1><p style="font-size:16px;line-height:1.6">${escapeHtml(intro)}</p><p style="font-size:16px;line-height:1.6">${escapeHtml(invite)}</p><p style="font-size:16px;line-height:1.6">It’s designed to work well on your phone 📱. For now, log in with your email to:</p><ul style="padding-left:24px;font-size:16px;line-height:1.8">${featureList}</ul><p style="font-size:16px;line-height:1.6">That’s it.</p><p style="margin:26px 0"><a href="${portalUrl}" style="display:inline-block;background:#176b5b;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:10px">👉 Open the OURMU Partner Portal</a></p><p style="font-size:16px;line-height:1.6">Please give it a try today. You can WhatsApp me with feedback or email <a href="mailto:community@ourmu.org" style="color:#176b5b">community@ourmu.org</a>.</p><p style="font-size:14px;line-height:1.6;color:#58706b">— The OurMU Community Team</p><p style="font-size:13px;line-height:1.6;color:#58706b">You’re receiving this one-time update as an active OurMU partner or administrator.</p></div></body></html>`;
    return {
      subject: subjects.portal_announcement,
      html,
      text: `🐟 Attention Partners!\n\n${intro}\n\n${invite}\n\nIt’s designed to work well on your phone 📱. For now, log in with your email to:\n• ${features.join("\n• ")}\n\nOpen the OURMU Partner Portal: ${portalUrl}\n\nPlease give it a try today. You can WhatsApp me with feedback or email community@ourmu.org.\n\nYou’re receiving this one-time update as an active OurMU partner or administrator.`,
    };
  }
  if (input.template === "magic_link") {
    // Primary sign-in emails are sent by signInWithOtp using Supabase's
    // default magic-link template. Keep this alias-only Resend output in
    // lockstep with that subject and markup so both contacts see the same UI.
    const actionUrl = escapeHtml(input.actionUrl ?? "");
    return {
      subject: subjects.magic_link,
      html: `<h2>Your sign-in link</h2><p>Follow the link below to sign in. This link expires one hour after it was requested and works once.</p><p><a href="${actionUrl}">Sign in</a></p>`,
    };
  }

  if (input.template === "investment_activated") {
    return renderInvestmentActivatedEmail(input.activationReceipt, input);
  }

  if (input.template === "maturity_notice" && input.maturityNotice) {
    return renderMaturityNoticeEmail(
      input.maturityNotice,
      input.actionUrl,
      input.detail,
    );
  }

  const action = input.actionUrl
    ? `<p><a href="${escapeHtml(input.actionUrl)}" style="background:#d7a747;color:#102923;padding:12px 18px;border-radius:999px;text-decoration:none;display:inline-block">Continue securely</a></p>`
    : "";
  const help = [
    "maturity_notice",
    "maturity_choice_confirmed",
    "maturity_action_needed",
    "maturity_fulfilled",
  ].includes(input.template)
    ? "Reply to this email to contact the OURMU team. Replies do not change your investment instructions."
    : "Never forward private application or sign-in links. OURMU will never ask for your NIN or bank details by email.";
  return {
    subject: subjects[input.template],
    html: `<div style="font-family:Arial,sans-serif;color:#102923;max-width:600px"><h1 style="font-size:24px">OURMU</h1><p>${escapeHtml(input.detail ?? subjects[input.template])}</p>${action}<p style="color:#5d6c67;font-size:13px">${help}</p></div>`,
  };
}

function renderMaturityNoticeEmail(
  notice: MaturityNoticeInput,
  actionUrl?: string,
  detail?: string,
) {
  const actual = hasActualReturn(notice) ? notice : null;
  const returnUgx = actual?.actualReturnUgx ?? notice.projectedReturnUgx;
  const basis = actual ? "Actual" : "Projected";
  const figures = actual
    ? [
        ["Principal invested", ugx(notice.principalUgx)],
        [
          `Actual ROI (${actual.actualPercent}%)`,
          ugx(actual.actualReturnUgx),
          `Originally projected ROI (${notice.projectedPercent}%): ${ugx(notice.projectedReturnUgx)}`,
        ],
        ["Actual total value", ugx(actual.actualValueUgx)],
      ]
    : [
        ["Principal invested", ugx(notice.principalUgx)],
        [
          `Projected ROI (${notice.projectedPercent}%)`,
          ugx(notice.projectedReturnUgx),
        ],
        ["Projected total value", ugx(notice.projectedValueUgx)],
      ];
  const partnerName = notice.partnerName?.trim() || "Partner";
  const title = notice.investmentName || notice.cycleTitle;
  const identity = [
    ["Investment", title],
    ["Cycle", notice.investmentName ? notice.cycleTitle : undefined],
    ["Investment account", notice.accountName],
  ]
    .filter(([, value]) => value)
    .map(
      ([label, value]) =>
        `<p style="margin:0 0 6px;font-size:14px;line-height:1.5">${label}: <strong>${escapeHtml(value!)}</strong></p>`,
    )
    .join("");
  const standing = figures
    .map(
      ([label, value, comparison]) =>
        `<p style="margin:0 0 14px;font-size:14px;line-height:1.5;color:#58706b">${escapeHtml(label)}<br><strong style="font-size:20px;color:#18332f">${escapeHtml(value)}</strong>${comparison ? `<br><span style="font-size:13px;color:#58706b">${escapeHtml(comparison)}</span>` : ""}</p>`,
    )
    .join("");
  const plans = MATURITY_CHOICES.map((option) => {
    const split = maturitySplits(notice.principalUgx, returnUgx, option.value);
    const amounts =
      option.value === "withdraw_roi_reinvest_principal"
        ? actual
          ? `Actual total: ${ugx(actual.actualValueUgx)}. Choose how much to withdraw and reinvest the rest.`
          : `Projected total: ${ugx(notice.projectedValueUgx)}. Amounts adjust proportionally if the final return changes; you will confirm revised amounts before processing.`
        : [
            split.payoutUgx > 0
              ? `${basis} payout: ${ugx(split.payoutUgx)}`
              : null,
            split.reinvestUgx > 0
              ? `${basis} reinvestment: ${ugx(split.reinvestUgx)}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ");
    return `<div style="border-top:1px solid #dce7e4;padding:16px 0"><p style="margin:0 0 5px;font-size:16px;line-height:1.5;font-weight:700;color:#18332f">${escapeHtml(option.label)}</p><p style="margin:0 0 5px;font-size:15px;line-height:1.6">${escapeHtml(option.description)}</p><p style="margin:0;font-size:13px;line-height:1.6;color:#58706b">${escapeHtml(amounts)}</p></div>`;
  }).join("");
  const action = actionUrl
    ? `<p style="margin:0 0 28px"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;background:#176b5b;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:10px">Choose your payout plan</a></p>`
    : "";
  return {
    // The name tells apart notices for investments maturing together.
    subject: title
      ? `Your OURMU investment (${title.replace(/\s+/g, " ")}) has matured — choose what happens next`
      : subjects.maturity_notice,
    html: `<div style="background:#f4f7f6;padding:32px 16px;font-family:Arial,sans-serif;color:#18332f"><div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:36px"><p style="margin:0 0 24px;color:#2f766b;font-size:13px;font-weight:700;letter-spacing:.12em">OURMU VENTURES</p><h1 style="margin:0 0 16px;font-size:28px;line-height:1.2;color:#18332f">Hello ${escapeHtml(partnerName)} 👋</h1><p style="margin:0 0 24px;font-size:17px;line-height:1.6">Your OURMU investment${title ? `, <strong>${escapeHtml(title)}</strong>,` : ""} matured on ${escapeHtml(notice.maturityDate)}. Here is your investment standing and the payout plan you can choose.</p><h2 style="margin:0 0 14px;font-size:18px;color:#18332f">Your investment standing</h2><div style="background:#f4f7f6;border-radius:12px;padding:20px 22px;margin:0 0 28px">${identity ? `<div style="margin:0 0 16px">${identity}</div>` : ""}${standing}</div><h2 style="margin:0 0 4px;font-size:18px;color:#18332f">The payout plan</h2>${plans}<p style="margin:8px 0 24px;font-size:15px;line-height:1.6">Payouts are scheduled for <strong>${escapeHtml(notice.payoutDate)}</strong>. ${escapeHtml(
      actual
        ? "These amounts use the actual return recorded for your cycle."
        : notice.actualPending
          ? "The actual return for your cycle is pending. You will confirm any revised amounts before anything is paid or reinvested."
          : "The amount actually paid follows the return recorded by the fund, which may differ from this projection.",
    )}</p>${action}<hr style="border:0;border-top:1px solid #dce7e4;margin:0 0 22px"><p style="margin:0;color:#58706b;font-size:13px;line-height:1.6">Reply to this email to contact the OURMU team. Replies do not change your investment instructions.</p></div></div>`,
    text: detail
      ? `${detail}${actionUrl ? `\n\nChoose your payout plan: ${actionUrl}` : ""}`
      : undefined,
  };
}

function renderInvestmentActivatedEmail(
  receipt: ActivationReceiptInput | undefined,
  fallback: { actionUrl?: string; detail?: string },
) {
  const actionUrl = receipt?.actionUrl ?? fallback.actionUrl;
  const name = receipt?.partnerName?.trim() || "Partner";
  const amount = receipt?.amountUgx?.trim();
  const receiptNo = receipt?.receiptNumber?.trim();
  const isReinvest = receipt?.isReinvestment === true;
  const heading = isReinvest
    ? "Your reinvestment is active"
    : "Your investment is active";
  const origin = receipt?.originalCycleName?.trim();
  const intro = isReinvest
    ? `Your reinvestment${amount ? ` of ${escapeHtml(amount)}` : ""}${origin ? ` from your matured ${escapeHtml(origin)} investment` : ""} is now active. The amount was transferred from your matured investment.`
    : `Your investment${amount ? ` of ${escapeHtml(amount)}` : ""} is now active.`;
  const settled = isReinvest ? receipt?.settlement : undefined;
  const settlement = settled
    ? `Your matured investment returned ${settled.returnUgx}. ` +
      (settled.payoutUgx
        ? `${settled.payoutUgx} was paid out to you${amount ? ` and ${amount} was reinvested` : ""}.`
        : `The full value${amount ? ` of ${amount}` : ""} was reinvested and nothing was paid out.`)
    : "";
  const agreementText =
    receipt?.agreement === "ready"
      ? "Your signed agreement can be downloaded from your investment page."
      : receipt?.agreement === "pending"
        ? "Your signed agreement is being prepared and will be available from your investment page."
        : "";
  const agreementLine = agreementText ? ` ${agreementText}` : "";
  const receiptLine = receiptNo && receipt?.receiptAttached === false
    ? `Your ${isReinvest ? "Reinvestment" : "Investment"} Receipt <strong>${escapeHtml(receiptNo)}</strong> is being prepared and will be available from your investment page.${agreementLine}`
    : receiptNo
    ? `Your ${isReinvest ? "Reinvestment" : "Investment"} Receipt <strong>${escapeHtml(receiptNo)}</strong> is attached to this email and available from your investment page.${agreementLine}`
    : `Your ${isReinvest ? "reinvestment" : "investment"} receipt is being prepared and will be available from your investment page.${agreementLine}`;
  const action = actionUrl
    ? `<p style="margin:0 0 28px"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;background:#176b5b;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:10px">View investment</a></p>`
    : "";
  const detailRows = [
    receipt?.accountName ? `<p>Investment account: <strong>${escapeHtml(receipt.accountName)}</strong></p>` : "",
    amount
      ? `<p style="margin:0 0 10px;font-size:14px;color:#58706b">Amount<br><strong style="font-size:20px;color:#18332f">${escapeHtml(amount)}</strong></p>`
      : "",
    receiptNo
      ? `<p style="margin:0 0 10px;font-size:14px;color:#58706b">Receipt number<br><strong style="font-size:16px;color:#18332f">${escapeHtml(receiptNo)}</strong></p>`
      : "",
  ].join("");
  return {
    subject: isReinvest
      ? "Your OURMU reinvestment is active"
      : subjects.investment_activated,
    html: `<div style="background:#f4f7f6;padding:32px 16px;font-family:'Open Sans',Arial,sans-serif;color:#18332f"><div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:36px"><p style="margin:0 0 24px;color:#2f766b;font-size:13px;font-weight:700;letter-spacing:.12em">OURMU VENTURES</p><h1 style="margin:0 0 16px;font-size:28px;line-height:1.2;color:#18332f">Hello ${escapeHtml(name)}</h1><p style="margin:0 0 16px;font-size:17px;line-height:1.6">${heading}. ${intro}</p>${settlement ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6">${escapeHtml(settlement)}</p>` : ""}<p style="margin:0 0 24px;font-size:15px;line-height:1.6">${receiptLine}</p>${detailRows ? `<div style="background:#f4f7f6;border-radius:12px;padding:20px 22px;margin:0 0 28px">${detailRows}</div>` : ""}${action}<hr style="border:0;border-top:1px solid #dce7e4;margin:0 0 22px"><p style="margin:0;color:#58706b;font-size:13px;line-height:1.6">Need help? Contact <a href="mailto:community@ourmu.org" style="color:#176b5b">community@ourmu.org</a>. Never forward private links. OURMU will never ask for your NIN or bank details by email.</p></div></div>`,
    text:
      `Hello ${name}, ${heading}. ` +
      (receipt?.accountName ? `Investment account: ${receipt.accountName}. ` : "") +
      (fallback.detail ? `${fallback.detail} ` : "") +
      (settlement ? `${settlement} ` : "") +
      (receiptNo ? `Receipt ${receiptNo}. ` : "") +
      (agreementText ? `${agreementText} ` : "") +
      (actionUrl ? `View your investment: ${actionUrl}` : ""),
  };
}

function renderAgentConfirmationEmail(confirmation: AgentConfirmationInput) {
  const minutes = `${confirmation.expiresInMinutes} minute${confirmation.expiresInMinutes === 1 ? "" : "s"}`;
  const intro = `An AI agent connected to your OURMU account (${confirmation.clientName}) is asking to make this change:`;
  const use = `If you asked for this, give the agent this code. It works once, only for this exact change, and expires in ${minutes}.`;
  const refuse =
    "If you did not ask for this, do not share the code. Nothing changes without it. You can review and remove connected agents here:";
  const never =
    "OURMU staff will never ask you for this code. Never forward this email.";
  return {
    subject: subjects.agent_confirmation_code,
    html: `<div style="font-family:Arial,sans-serif;color:#102923;max-width:600px"><h1 style="font-size:24px">OURMU</h1><p>${escapeHtml(intro)}</p><p style="border-left:4px solid #d7a747;margin:16px 0;padding:8px 14px;white-space:pre-line">${escapeHtml(confirmation.summary)}</p><p>${escapeHtml(use)}</p><p style="font-size:30px;font-weight:700;letter-spacing:.2em;margin:18px 0">${escapeHtml(confirmation.code)}</p><p>${escapeHtml(refuse)} <a href="${escapeHtml(confirmation.manageUrl)}">${escapeHtml(confirmation.manageUrl)}</a></p><p style="color:#5d6c67;font-size:13px">${escapeHtml(never)}</p></div>`,
    text: `${intro}\n\n${confirmation.summary}\n\n${use}\n\nCode: ${confirmation.code}\n\n${refuse} ${confirmation.manageUrl}\n\n${never}`,
  };
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>'"]/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[
        char
      ]!,
  );
}
