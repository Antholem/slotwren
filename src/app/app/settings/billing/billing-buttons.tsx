"use client";

import { ExternalLink } from "lucide-react";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import type { Result } from "@/lib/result";

import { openBillingPortalAction, startCheckoutAction } from "./actions";

/**
 * A button that asks the server for a Stripe-hosted page (Checkout or the
 * Customer Portal) and goes there. A refusal (billing not set up, Stripe
 * down) shows its message under the button.
 */
function StripeButton({
  run,
  children,
  variant = "default",
}: {
  run: () => Promise<Result<{ url: string }>>;
  children: React.ReactNode;
  variant?: "default" | "outline" | "secondary";
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        variant={variant}
        className="h-11 w-full px-5 text-label sm:w-fit"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const result = await run();
            if (result.ok) window.location.assign(result.data.url);
            else setError(result.error.message);
          })
        }
      >
        {children}
      </Button>
      <p role="alert" className="text-body-sm text-danger-text empty:hidden">
        {error}
      </p>
    </div>
  );
}

export function UpgradeButton() {
  return <StripeButton run={startCheckoutAction}>Upgrade to Pro</StripeButton>;
}

export function ManageBillingButton({
  label,
  variant = "secondary",
  external = false,
}: {
  label: string;
  variant?: "default" | "outline" | "secondary";
  external?: boolean;
}) {
  return (
    <StripeButton run={openBillingPortalAction} variant={variant}>
      {label}
      {external && <ExternalLink aria-hidden />}
    </StripeButton>
  );
}
