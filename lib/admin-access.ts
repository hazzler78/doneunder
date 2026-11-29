import "server-only";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type AdminGate = { ok: true; userId: string } | { ok: false; status: 401 | 403 };

/** Same rule as the rest of the app: public.users.role must be admin. */
export async function requireAdmin(): Promise<AdminGate> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, status: 401 };

  const { data: actor, error } = await supabase.from("users").select("role").eq("id", user.id).maybeSingle();
  if (error) throw new Error(error.message);
  if (actor?.role !== "admin") return { ok: false, status: 403 };
  return { ok: true, userId: user.id };
}
