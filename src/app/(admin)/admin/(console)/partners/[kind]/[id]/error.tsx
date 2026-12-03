"use client";
import Link from "next/link";
import { Button } from "@/components/ui/button";
export default function PartnerPortfolioError({
  retry,
}: {
  retry: () => void;
}) {
  return (
    <div className="card" role="alert">
      <h1 className="page-title">Portfolio unavailable</h1>
      <p>We couldn’t load this portfolio. Please try again.</p>
      <p className="admin-investment-filter-actions">
        <Button type="button" onClick={() => retry()}>
          Try again
        </Button>
        <Button asChild variant="secondary">
          <Link href="/admin/partners">Find a partner</Link>
        </Button>
      </p>
    </div>
  );
}
