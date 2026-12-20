import { Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";

/**
 * Shown on every dashboard page while in the shared demo business. "Create
 * your own business" signs the demo out (POST, like the account menu) and
 * goes to sign-in; signing in from there continues to onboarding.
 */
export function DemoBanner() {
  return (
    <section
      aria-label="Demo"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-info-soft px-4 py-2.5 text-info-text sm:px-6"
    >
      <p className="flex min-w-0 flex-1 items-center gap-2 text-body-sm">
        <Sparkles aria-hidden className="size-4 shrink-0" />
        <span>
          <strong className="font-semibold">You&rsquo;re exploring a demo</strong> — data resets
          nightly.
        </span>
      </p>
      <form action="/auth/sign-out" method="post">
        <input type="hidden" name="next" value="/onboarding" />
        <Button type="submit" size="sm" className="h-9 px-3">
          Create your own business
        </Button>
      </form>
    </section>
  );
}
