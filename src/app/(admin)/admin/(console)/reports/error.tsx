"use client";
import { Button } from "@/components/ui/button";
export default function ReportsError({ retry }: { retry: () => void }) {
  return (
    <div className="card" role="alert">
      <h1>Report unavailable</h1>
      <p>We couldn’t load the report figures. Please try again.</p>
      <Button type="button" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
