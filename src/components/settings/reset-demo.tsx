"use client";

import { Loader2, RotateCcw } from "lucide-react";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import type { Result } from "@/lib/result";

type ResetDemo = () => Promise<Result<{ bookings: number; at: string }, string>>;

/**
 * "Reset demo now", for the demo's admins (DEMO_ADMIN_EMAILS): the nightly
 * reset, on demand. Also how a fresh production database gets the demo.
 */
export function ResetDemoCard({ reset }: { reset: ResetDemo }) {
  const [pending, start] = useTransition();
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  function run() {
    setStatus(null);
    start(async () => {
      const result = await reset();
      setStatus(
        result.ok
          ? {
              tone: "ok",
              text: `Demo reset: Lumen Studio has ${result.data.bookings} fresh bookings.`,
            }
          : { tone: "error", text: result.error.message },
      );
    });
  }

  return (
    <section
      aria-labelledby="reset-demo-heading"
      className="flex flex-col gap-4 rounded-xl border bg-card p-5 sm:p-8"
    >
      <div className="flex flex-col gap-1">
        <h2 id="reset-demo-heading" className="text-title">
          Live demo
        </h2>
        <p className="text-body-sm text-muted-foreground">
          Recreate Lumen Studio now, as the nightly reset does at 03:00 (Manila): fresh bookings,
          the sample AI chats, and nothing visitors added.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" className="h-11" disabled={pending} onClick={run}>
          {pending ? <Loader2 aria-hidden className="animate-spin" /> : <RotateCcw aria-hidden />}
          {pending ? "Resetting…" : "Reset demo now"}
        </Button>
        <p
          role="status"
          className={
            status?.tone === "error"
              ? "text-body-sm text-danger-text"
              : "text-body-sm text-success-text"
          }
        >
          {status?.text}
        </p>
      </div>
    </section>
  );
}
