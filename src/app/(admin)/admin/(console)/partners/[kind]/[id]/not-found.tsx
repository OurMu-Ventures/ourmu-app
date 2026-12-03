import Link from "next/link";
import { Button } from "@/components/ui/button";
export default function PartnerPortfolioNotFound() {
  return (
    <div className="card">
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>Partner not found</h1>
      <p>
        This portfolio link is invalid, or the partner record no longer exists.
      </p>
      <Button asChild variant="secondary">
        <Link href="/admin/partners">Find a partner</Link>
      </Button>
    </div>
  );
}
