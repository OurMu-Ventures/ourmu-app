import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { LinkStatus } from "@/components/ui/link-status";
export const metadata: Metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <main id="main" className="narrow">
      <p className="eyebrow">Private partner access</p>
      <h1 className="page-title">Not available</h1>
      <p className="lead">
        This page does not exist, or the link may be invalid, expired, already
        used or revoked.
      </p>
      <Button asChild variant="secondary">
        <Link href="/">
          Return home <LinkStatus label="Loading homepage" />
        </Link>
      </Button>
    </main>
  );
}
