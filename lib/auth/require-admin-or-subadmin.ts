// lib/auth/require-admin-or-subadmin.ts
// ADMIN + SUBADMIN 전용 API 보호 (USER 차단): 로그인 쿠키로 사용자 확인 → user_roles에서 역할 확인
// (require-admin.ts 와 동일한 방식, 허용 역할만 ADMIN/SUBADMIN)
import { createClient } from "@/lib/supabase/server";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";

export type RequireAdminOrSubadminResult =
  | { ok: true; userId: string; role: "ADMIN" | "SUBADMIN" }
  | { ok: false; status: 401 | 403 | 500; error: string };

export async function requireAdminOrSubadmin(): Promise<RequireAdminOrSubadminResult> {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) {
    return { ok: false, status: 401, error: "로그인이 필요합니다." };
  }

  const supabaseAdmin = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const { data, error: roleError } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .maybeSingle();

  if (roleError) {
    console.error("requireAdminOrSubadmin user_roles 조회 오류:", roleError.message);
    return { ok: false, status: 500, error: "권한 확인 중 오류가 발생했습니다." };
  }

  if (data?.role !== "ADMIN" && data?.role !== "SUBADMIN") {
    return { ok: false, status: 403, error: "관리자만 사용할 수 있습니다." };
  }

  return { ok: true, userId: user.id, role: data.role };
}