// app/api/pii-reveal/route.ts
// [개인정보] 가려진 정보(홈페이지 문의의 전화번호·담당자·메모)를 원래 값으로 1건씩 열람하는 라우트.
//
// 처리 순서
//   1) 로그인 확인 → 2) 역할 확인(ADMIN/SUBADMIN) → 3) 열람 허용 직원인지(pii_viewers)
//   4) 최근 10분 PIN 실패 5회 이상이면 차단(LOCKED)
//   5) PIN 확인(verify_employee_pin) — 틀리면 기록, 5번째 실패 시 경고 메일 발송
//   6) 원래 값 조회 → 열람 기록(OK) 저장에 성공한 경우에만 반환
//
// 모든 시도는 pii_access_logs에 기록된다 (쓰기는 service_role만 가능 — 화면에서 위조 불가).
// created_at은 DB가 자동 기록하므로 코드에서 입력하지 않는다.

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";

const LOCK_MINUTES = 10;
const MAX_FAILS = 5;
const ALERT_TO = "bonusmate@naver.com";
const SOURCES = ["bdp_inquiry"] as const;
type Source = (typeof SOURCES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function sendAlertMail(info: { employeeName: string; accountEmail: string; targetId: string }) {
  const apiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.RESEND_FROM_EMAIL || "BONUSMATE HR <noreply@bonusmate.co.kr>";
  if (!apiKey) {
    console.error("[pii-reveal] RESEND_API_KEY 없음 — 경고 메일 미발송");
    return;
  }
  const whenKST = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
  const html = `
<div style="font-family:'Malgun Gothic','맑은 고딕',sans-serif;font-size:14px;color:#222;line-height:1.6">
  <h3 style="margin:0 0 12px;color:#b91c1c">⚠️ 개인정보 열람 PIN ${MAX_FAILS}회 실패 — ${LOCK_MINUTES}분 차단</h3>
  <p style="margin:0 0 8px">BONUSMATE ERP 견적서 &gt; 홈페이지 문의에서 원래 정보 열람 PIN이 연속으로 틀렸습니다.</p>
  <ul style="margin:0 0 12px;padding-left:18px">
    <li>시각(KST): ${whenKST}</li>
    <li>PIN 대상 직원: ${info.employeeName}</li>
    <li>로그인 계정: ${info.accountEmail}</li>
    <li>열람 시도 문의 ID: ${info.targetId}</li>
  </ul>
  <p style="margin:0;color:#666;font-size:12px">해당 직원의 열람은 ${LOCK_MINUTES}분간 차단됩니다. 본인이 시도한 것이 아니라면 PIN 변경을 검토하세요.<br>※ 자동 발송 메일입니다.</p>
</div>`;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: fromEmail,
        to: [ALERT_TO],
        subject: `[BONUSMATE ERP] 개인정보 열람 PIN ${MAX_FAILS}회 실패 경고 - ${info.employeeName}`,
        html,
      }),
    });
    if (!res.ok) console.error("[pii-reveal] 경고 메일 발송 실패:", await res.text());
    else console.log(`[pii-reveal] 경고 메일 발송 완료 → ${ALERT_TO}`);
  } catch (e) {
    console.error("[pii-reveal] 경고 메일 발송 오류:", e);
  }
}

export async function POST(req: Request) {
  // 1) 로그인 확인
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  }

  const mainAdmin = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  // 2) 역할 확인 — ADMIN/SUBADMIN만 허용
  const { data: roleRow } = await mainAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .maybeSingle();
  if (roleRow?.role !== "ADMIN" && roleRow?.role !== "SUBADMIN") {
    return NextResponse.json({ error: "권한이 없습니다." }, { status: 403 });
  }

  // 입력값 확인
  const body = await req.json().catch(() => null);
  const source = String(body?.source ?? "") as Source;
  const targetId = String(body?.target_id ?? "");
  const employeeId = String(body?.employee_id ?? "");
  const pin = String(body?.pin ?? "");
  if (!SOURCES.includes(source) || !UUID_RE.test(targetId) || !UUID_RE.test(employeeId) || !pin || pin.length > 20) {
    return NextResponse.json({ error: "잘못된 요청입니다." }, { status: 400 });
  }

  const { data: emp } = await mainAdmin
    .from("employees")
    .select("id,name")
    .eq("id", employeeId)
    .maybeSingle();
  if (!emp) {
    return NextResponse.json({ error: "직원을 찾을 수 없습니다." }, { status: 400 });
  }

  async function writeLog(result: "OK" | "WRONG_PIN" | "NOT_SET" | "NOT_ALLOWED" | "LOCKED" | "ERROR") {
    const { error } = await mainAdmin.from("pii_access_logs").insert({
      auth_user_id: user!.id,
      employee_id: emp!.id,
      employee_name: emp!.name,
      source,
      target_id: targetId,
      result,
    });
    if (error) console.error("[pii-reveal] pii_access_logs insert 오류:", error.message);
    return !error;
  }

  // 3) 열람 허용 직원 확인
  const { data: viewer } = await mainAdmin
    .from("pii_viewers")
    .select("employee_id")
    .eq("employee_id", emp.id)
    .maybeSingle();
  if (!viewer) {
    await writeLog("NOT_ALLOWED");
    return NextResponse.json({ error: "원래 정보 열람이 허용되지 않은 직원입니다." }, { status: 403 });
  }

  // 4) 차단 확인 — 최근 10분 안에서, 마지막 성공(OK) 이후의 PIN 실패 횟수
  const since = new Date(Date.now() - LOCK_MINUTES * 60 * 1000).toISOString();
  const { data: recent, error: recentErr } = await mainAdmin
    .from("pii_access_logs")
    .select("result,created_at")
    .eq("employee_id", emp.id)
    .in("result", ["OK", "WRONG_PIN"])
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(50);
  if (recentErr) {
    console.error("[pii-reveal] 실패 횟수 조회 오류:", recentErr.message);
    return NextResponse.json({ error: "확인 중 오류가 발생했습니다." }, { status: 500 });
  }
  let fails = 0;
  for (const r of recent ?? []) {
    if (r.result === "OK") break;
    fails++;
  }
  if (fails >= MAX_FAILS) {
    await writeLog("LOCKED");
    return NextResponse.json(
      { error: `PIN ${MAX_FAILS}회 실패로 ${LOCK_MINUTES}분간 열람이 차단되었습니다. 잠시 후 다시 시도하세요.` },
      { status: 429 }
    );
  }

  // 5) PIN 확인 — 로그인 사용자 세션으로 호출 (verify_employee_pin은 auth.uid()가 있어야 동작)
  const { data: pinResult, error: pinErr } = await supabase.rpc("verify_employee_pin", {
    p_employee_id: emp.id,
    p_pin: pin,
  });
  if (pinErr) {
    console.error("[pii-reveal] verify_employee_pin 오류:", pinErr.message);
    await writeLog("ERROR");
    return NextResponse.json({ error: "PIN 확인 중 오류가 발생했습니다." }, { status: 500 });
  }
  if (pinResult === "NOT_SET" || pinResult === "NOT_FOUND") {
    await writeLog("NOT_SET");
    return NextResponse.json({ error: "PIN이 설정되지 않았습니다." }, { status: 400 });
  }
  if (pinResult !== "OK") {
    await writeLog("WRONG_PIN");
    const failsNow = fails + 1;
    if (failsNow >= MAX_FAILS) {
      await sendAlertMail({ employeeName: emp.name, accountEmail: user.email ?? "", targetId });
      return NextResponse.json(
        { error: `PIN ${MAX_FAILS}회 실패로 ${LOCK_MINUTES}분간 열람이 차단되었습니다.` },
        { status: 429 }
      );
    }
    return NextResponse.json(
      { error: `PIN이 올바르지 않습니다. (남은 시도 ${MAX_FAILS - failsNow}회)` },
      { status: 400 }
    );
  }

  // 6) 원래 값 조회 (bdp2026 프로젝트)
  const bdpUrl = process.env.BDP_SUPABASE_URL;
  const bdpServiceKey = process.env.BDP_SUPABASE_SERVICE_ROLE_KEY;
  if (!bdpUrl || !bdpServiceKey) {
    await writeLog("ERROR");
    return NextResponse.json({ error: "BDP 환경변수가 설정되지 않았습니다." }, { status: 500 });
  }
  const bdpAdmin = createSupabaseClient(bdpUrl, bdpServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: row, error: rowErr } = await bdpAdmin
    .from("public_inquiries")
    .select("id,phone,contact_name,memo")
    .eq("id", targetId)
    .maybeSingle();
  if (rowErr || !row) {
    await writeLog("ERROR");
    return NextResponse.json({ error: "문의를 찾을 수 없습니다." }, { status: 404 });
  }

  // 열람 기록 저장에 실패하면 원래 값을 내려주지 않는다 (기록 없는 열람 방지)
  const logged = await writeLog("OK");
  if (!logged) {
    return NextResponse.json({ error: "열람 기록 저장에 실패하여 표시할 수 없습니다." }, { status: 500 });
  }

  return NextResponse.json({ data: row });
}

// 열람 허용 직원 목록 (PIN 모달에 표시할 직원 — 이름만, PIN 정보 없음)
export async function GET() {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  }
  const mainAdmin = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
  const { data: roleRow } = await mainAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .maybeSingle();
  if (roleRow?.role !== "ADMIN" && roleRow?.role !== "SUBADMIN") {
    return NextResponse.json({ error: "권한이 없습니다." }, { status: 403 });
  }
  const { data, error } = await mainAdmin
    .from("pii_viewers")
    .select("employee_id, employees(name, resign_date)");
  if (error) {
    console.error("[pii-reveal] pii_viewers 조회 오류:", error.message);
    return NextResponse.json({ error: "열람 가능 직원 조회 실패" }, { status: 500 });
  }
  const viewers = (data ?? [])
    .map((v: any) => ({ id: v.employee_id as string, name: v.employees?.name as string, resign_date: v.employees?.resign_date as string | null }))
    .filter((v) => !!v.name && !v.resign_date)
    .map(({ id, name }) => ({ id, name }));
  return NextResponse.json({ data: viewers });
}