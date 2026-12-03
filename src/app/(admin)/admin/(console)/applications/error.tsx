"use client";
import { Button } from "@/components/ui/button";
export default function ApplicationsError({ retry }: { retry: () => void }) {
  return (
    <div className="card" role="alert">
      <h1 className="page-title">
        Applications unavailable
      </h1>
      <p>We couldn’t complete the request. Please try again.</p>
      <Button type="button" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
