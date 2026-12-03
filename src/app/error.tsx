"use client";
import { Button } from "@/components/ui/button";
export default function ErrorPage({
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <main id="main" className="narrow">
      <div role="alert">
        <p className="eyebrow">Private partner access</p>
        <h1 className="page-title">Something went wrong</h1>
        <p>
          No sensitive details have been displayed. You can safely try again.
        </p>
        <Button type="button" onClick={() => retry()}>
          Try again
        </Button>
      </div>
    </main>
  );
}
