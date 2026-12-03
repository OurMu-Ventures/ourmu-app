import { ShellNav, type ShellLink } from "@/components/ShellNav";
const partnerLinks: ShellLink[] = [
  {
    href: "/dashboard",
    label: "Overview",
    status: "Opening overview",
    icon: "overview",
  },
  {
    href: "/profile",
    label: "Profile",
    status: "Opening profile",
    icon: "profile",
  },
  {
    href: "/investments/new",
    label: "Invest",
    status: "Opening investment form",
    icon: "invest",
  },
  {
    href: "/investments",
    label: "Investments",
    status: "Opening investments",
    icon: "investments",
  },
  {
    href: "/accounts",
    label: "Accounts",
    status: "Opening accounts",
    icon: "accounts",
  },
  {
    href: "/newsletters",
    label: "Newsletter",
    status: "Opening newsletters",
    icon: "newsletter",
  },
];
const adminLinks: ShellLink[] = [
  {
    href: "/admin",
    label: "Admin overview",
    status: "Opening admin overview",
    icon: "overview",
  },
  {
    href: "/admin/activations",
    label: "Activations",
    status: "Opening activations",
    icon: "activations",
  },
  {
    href: "/admin/maturities?tab=withdrawals",
    label: "Withdrawals",
    status: "Opening withdrawals",
    icon: "withdrawals",
  },
  {
    href: "/admin/deposits",
    label: "Deposits",
    status: "Opening deposits",
    icon: "deposits",
  },
  {
    href: "/admin/applications",
    label: "Applications",
    status: "Opening applications",
    icon: "applications",
  },
  {
    href: "/admin/partners",
    label: "Partners",
    status: "Opening partners",
    icon: "partners",
  },
  {
    href: "/admin/imports",
    label: "Imports",
    status: "Opening imports",
    icon: "imports",
  },
  {
    href: "/admin/cycles",
    label: "Cycles",
    status: "Opening cycles",
    icon: "cycles",
  },
  {
    href: "/admin/investments",
    label: "Investments",
    status: "Opening investments",
    icon: "adminInvestments",
  },
  {
    href: "/admin/maturities",
    label: "Maturities",
    status: "Opening maturities",
    icon: "maturities",
  },
  {
    href: "/admin/reports",
    label: "Reports",
    status: "Opening reports",
    icon: "reports",
  },
  {
    href: "/admin/audit",
    label: "Audit",
    status: "Opening audit log",
    icon: "audit",
  },
  { href: "/admin/jobs", label: "Jobs", status: "Opening jobs", icon: "jobs" },
  {
    href: "/admin/announcements",
    label: "Announcements",
    status: "Opening announcements",
    icon: "announcements",
  },
  {
    href: "/admin/newsletters",
    label: "Newsletter",
    status: "Opening newsletters",
    icon: "newsletter",
  },
  {
    href: "/admin/settings",
    label: "Settings",
    status: "Opening settings",
    icon: "settings",
  },
];
export function AppShell({
  children,
  admin = false,
}: {
  children: React.ReactNode;
  admin?: boolean;
}) {
  return (
    <main id="main" className="shell">
      <ShellNav
        links={admin ? adminLinks : partnerLinks}
        label={admin ? "Administration" : "Partner portal"}
      />
      <section className="shell-content">{children}</section>
    </main>
  );
}
