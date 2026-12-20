import type { SupabaseClient } from "@supabase/supabase-js";

import { DEMO_OWNER } from "./lumen-studio";

/**
 * The demo owner's Auth user id, creating the user (email confirmed, no
 * password) on first use. Needs a client made with the secret key. Shared by
 * `pnpm db:seed`, the demo reset and the demo sign-in.
 */
export async function ensureDemoOwner(supabase: SupabaseClient): Promise<string> {
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const existing = data.users.find((user) => user.email === DEMO_OWNER.email);
    if (existing) return existing.id;
    if (data.users.length < 200) break;
  }

  const { data, error } = await supabase.auth.admin.createUser({
    email: DEMO_OWNER.email,
    email_confirm: true,
    user_metadata: { full_name: DEMO_OWNER.fullName },
  });
  if (error) {
    // Another reset or sign-in created it meanwhile.
    if (error.code === "email_exists") return ensureDemoOwner(supabase);
    throw error;
  }
  return data.user.id;
}
