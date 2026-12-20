"use client";

import { Loader2, Sparkles } from "lucide-react";
import { useFormStatus } from "react-dom";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * "Try the live demo": posts to the server action that signs this browser in
 * as Lumen Studio's demo owner. A plain form, so it works before JavaScript
 * loads. Used on the sign-in page (and the landing page).
 */
export function DemoButton({
  action,
  className,
}: {
  action: () => Promise<void>;
  className?: string;
}) {
  return (
    <form action={action} className={className}>
      <SubmitButton />
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant="outline"
      disabled={pending}
      className={cn("h-11 w-full text-label")}
    >
      {pending ? <Loader2 aria-hidden className="animate-spin" /> : <Sparkles aria-hidden />}
      {pending ? "Opening the demo…" : "Try the live demo"}
    </Button>
  );
}
