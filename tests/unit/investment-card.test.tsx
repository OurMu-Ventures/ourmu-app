// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/actions/investments", () => ({
  renameInvestment: vi.fn(),
  renameInvestmentForm: vi.fn(),
}));

import {
  InvestmentCard,
  type InvestmentCardData,
} from "@/components/InvestmentCard";

afterEach(() => {
  cleanup();
});

const baseItem: InvestmentCardData = {
  investmentId: "00000000-0000-4000-8000-000000000001",
  alias: null,
  defaultTitle: "Cycle One",
  name: "Cycle One",
  status: "active",
  statusLabel: "Active",
  principalUgx: 250000,
  profitUgx: 75000,
  payoutUgx: 325000,
  maturityDate: "2026-07-01T00:00:00.000Z",
  startIso: "2026-01-01T00:00:00.000Z",
  detailHref: "/investments/1",
  detailLabel: "View details",
  detailStatus: "Opening investment details",
};

async function reveal(label: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: label }));
  return user;
}

describe("InvestmentCard computed-metric hints", () => {
  it("shows the matured action as a button-styled link to investment details", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          status: "matured",
          detailLabel: "Withdraw or Re-invest",
          detailAction: true,
        }}
      />,
    );

    const action = screen.getByRole("link", { name: "Withdraw or Re-invest" });
    expect(action).toHaveAttribute("href", "/investments/1");
    expect(action).toHaveClass("maturity-action");
  });

  it("renders paid records as details even if a caller supplies a maturity action", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          status: "matured",
          isPaid: true,
          detailLabel: "Withdraw or Re-invest",
          detailAction: true,
        }}
      />,
    );
    expect(
      screen.queryByRole("link", { name: "Withdraw or Re-invest" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View details" })).not.toHaveClass(
      "maturity-action",
    );
  });

  it.each([
    ["reserved", false, false, false, false],
    ["active", false, false, false, false],
    ["matured", false, true, true, true],
    ["matured", false, false, true, false],
    ["matured", true, true, true, false],
    ["expired", false, false, true, false],
    ["rejected", false, false, true, false],
  ])(
    "styles a %s card (paid: %s, choice open: %s)",
    (status, isPaid, detailAction, inactive, open) => {
      render(
        <InvestmentCard item={{ ...baseItem, status, isPaid, detailAction }} />,
      );
      const card = screen.getByRole("article");
      expect(card.classList.contains("invest-card-inactive")).toBe(inactive);
      expect(card.classList.contains("invest-card-open")).toBe(open);
    },
  );

  it("shows principal without a unit count", async () => {
    render(<InvestmentCard item={baseItem} />);

    expect(screen.getByText("Cycle One")).toBeInTheDocument();
    expect(screen.queryByText(/units/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "How units are calculated" }),
    ).not.toBeInTheDocument();

    const user = await reveal("How principal is calculated");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Amount you contributed to this placement.",
    );
    await user.keyboard("{Escape}");
  });

  it("explains projected profit and total for non-paid placements", async () => {
    render(<InvestmentCard item={{ ...baseItem, isPaid: false }} />);

    let user = await reveal("How profit is calculated");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Total payout minus principal, using this placement's projected rate. This is a projection, not a guarantee.",
    );
    await user.keyboard("{Escape}");

    user = await reveal("How total at maturity is calculated");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Principal plus projected profit. This is a projection, not a guarantee.",
    );
  });

  it("explains profit and total with recorded amounts for paid placements", async () => {
    render(<InvestmentCard item={{ ...baseItem, isPaid: true }} />);

    let user = await reveal("How profit is calculated");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Total payout minus principal, using the recorded paid amount.",
    );
    await user.keyboard("{Escape}");

    user = await reveal("How total at maturity is calculated");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "The recorded payout for this paid placement.",
    );
  });

  it("explains maturity progress", async () => {
    render(<InvestmentCard item={baseItem} />);

    await reveal("How maturity progress is calculated");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Time elapsed between placement creation and maturity. Matured or past-due placements show 100%.",
    );
  });

  it("exposes exactly four computed-metric hints and no hint on maturity date", async () => {
    render(<InvestmentCard item={baseItem} />);
    const buttons = screen.getAllByRole("button", { name: /^How / });
    expect(buttons).toHaveLength(4);
    expect(
      screen.queryByRole("button", { name: /maturity date/i }),
    ).not.toBeInTheDocument();
  });
});

describe("InvestmentCard return basis", () => {
  it("labels actual returns, including revisable ones before maturity", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          returnBasis: "actual",
          returnRevisable: true,
          profitUgx: 68375,
          payoutUgx: 318375,
        }}
      />,
    );
    expect(screen.getByText("UGX 68,375.00")).toBeVisible();
    expect(
      screen.getByText("Actual · may be revised until maturity"),
    ).toBeVisible();
  });

  it("shows a pending actual return on matured projections", () => {
    render(
      <InvestmentCard
        item={{ ...baseItem, status: "matured", returnPending: true }}
      />,
    );
    expect(screen.getByText("Actual return pending")).toBeVisible();
  });

  it("marks plain projections and leaves paid history unlabelled", () => {
    const { unmount } = render(<InvestmentCard item={baseItem} />);
    expect(screen.getByText("Projected")).toBeVisible();
    unmount();
    render(<InvestmentCard item={{ ...baseItem, isPaid: true }} />);
    expect(screen.queryByText("Projected")).toBeNull();
    expect(screen.queryByText("Actual return")).toBeNull();
  });
});

describe("deposit upload rollout", () => {
  it("does not advertise uploads by default", () => {
    render(<InvestmentCard item={{ ...baseItem, status: "reserved" }} />);
    expect(
      screen.queryByText("Upload deposit slip (optional)"),
    ).not.toBeInTheDocument();
  });
  it("advertises uploads only when enabled for a pending reservation", () => {
    render(
      <InvestmentCard
        depositUploadsEnabled
        item={{ ...baseItem, status: "reserved" }}
      />,
    );
    expect(screen.getByText("Upload deposit slip (optional)")).toHaveAttribute(
      "href",
      `/investments/${baseItem.investmentId}#deposit-slips`,
    );
  });
});

describe("investment cycle chronology", () => {
  it("keeps the official cycle visible alongside a custom label and receipt date", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          alias: "School fees",
          defaultTitle: "October 2026 cycle",
          recordedDate: { label: "Reinvested", value: "2026-10-20" },
          maturityDate: "2027-03-31",
        }}
      />,
    );
    expect(screen.getByText("School fees")).toBeInTheDocument();
    expect(screen.getByText("October 2026 cycle")).toBeInTheDocument();
    expect(screen.getByText(/Reinvested 20 Oct 2026/)).toBeInTheDocument();
    expect(screen.getByText("31 Mar 2027")).toBeInTheDocument();
  });
  it("shows a pending destination separately from the matured source investment", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          status: "matured",
          statusLabel: "matured",
          defaultTitle: "May 2026 cycle",
          pendingReinvestment: {
            name: "November 2026",
            maturity_date: "2027-04-30",
          },
        }}
      />,
    );
    expect(
      screen.getByText(/Reinvestment pending — November 2026 cycle/),
    ).toHaveTextContent("Expected maturity 30 Apr 2027");
    expect(
      screen.getByText(/This has not yet become an active investment/),
    ).toBeInTheDocument();
    expect(screen.getByText("May 2026 cycle")).toBeInTheDocument();
  });
});

it.each([" November 2026 ", ""])("normalizes pending cycle name %j", (name) => {
  render(
    <InvestmentCard
      item={{
        ...baseItem,
        pendingReinvestment: { name, maturity_date: "2027-04-30" },
      }}
    />,
  );
  expect(screen.getByText(/Reinvestment pending/)).toHaveTextContent(
    name.trim()
      ? "Reinvestment pending — November 2026 cycle."
      : "Reinvestment pending — OURMU investment.",
  );
});

describe("where an investment came from and went", () => {
  it("names and links the matured investment a reinvestment came from", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          recordedDate: { label: "Reinvested", value: "2026-12-25" },
          reinvestedFrom: { investmentId: "june", cycleTitle: "June 2026 cycle" },
        }}
      />,
    );
    const link = screen.getByRole("link", { name: "June 2026 cycle" });
    expect(link).toHaveAttribute("href", "/investments/june");
    expect(link.closest("p")).toHaveTextContent(
      "Reinvested from June 2026 cycle · 25 Dec 2026",
    );
  });

  it("marks a bank-funded investment as a new deposit", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          newDeposit: true,
          recordedDate: { label: "Payment received", value: "2026-12-13" },
        }}
      />,
    );
    expect(
      screen.getByText("New deposit · Payment received 13 Dec 2026"),
    ).toBeVisible();
  });

  it("links a matured investment to the one it became", () => {
    render(
      <InvestmentCard
        item={{
          ...baseItem,
          status: "matured",
          reinvestedInto: { investmentId: "dec", cycleTitle: "December 2026 cycle" },
        }}
      />,
    );
    const link = screen.getByRole("link", { name: "December 2026 cycle" });
    expect(link).toHaveAttribute("href", "/investments/dec");
    expect(link.closest("p")).toHaveTextContent(
      "Reinvested into December 2026 cycle",
    );
  });

  it("claims no origin when none is recorded", () => {
    render(<InvestmentCard item={baseItem} />);
    expect(screen.queryByText(/New deposit|Reinvested/)).toBeNull();
  });
});
