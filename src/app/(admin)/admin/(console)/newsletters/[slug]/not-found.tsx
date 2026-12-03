import Link from "next/link";
import { Button } from "@/components/ui/button";
export default function NewsletterNotFound() {
  return (
    <div className="card">
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>Newsletter not found</h1>
      <p>
        This issue has not been published, or the link is incorrect.
      </p>
      <Button asChild variant="secondary">
        <Link href="/admin/newsletters">Back to newsletters</Link>
      </Button>
    </div>
  );
}
