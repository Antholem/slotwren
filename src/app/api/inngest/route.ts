import { serve } from "inngest/next";

import { inngest } from "@/server/jobs/client";
import { functions } from "@/server/jobs/functions";

/*
 * Inngest calls this to register and run our functions (reminders). Requests
 * are signed with INNGEST_SIGNING_KEY in production; the local dev server
 * (INNGEST_DEV=1, `pnpm jobs:dev`) needs no keys.
 *
 * No session, proxy or same-site check runs in front of it (the proxy matcher
 * leaves /api alone): the SDK verifies every request itself. In cloud mode an
 * unsigned GET, such as opening this URL in a browser, answers 401
 * {"message":"Unauthorized"} by design. Only Inngest's signed requests get the
 * introspection (tests/unit/inngest-route.test.ts).
 */
export const { GET, POST, PUT } = serve({ client: inngest, functions });
