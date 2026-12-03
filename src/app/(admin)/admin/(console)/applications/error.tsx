"use client";
import { Button } from "@/components/ui/button";
export default function ApplicationsError({ retry }: { retry: () => void }) {
  return (
    <div className="card" role="alert">
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>
        Applications unavailable
      </h1>
      <p>We couldn’t complete the request. Please try again.</p>
      <Button type="button" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
