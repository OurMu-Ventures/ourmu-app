"use client";
import { Button } from "@/components/ui/button";
export default function PartnerError({
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <div className="card" role="alert">
      <h1 className="page-title">
        Something went wrong
      </h1>
      <p>No sensitive details have been displayed. You can safely try again.</p>
      <Button type="button" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
