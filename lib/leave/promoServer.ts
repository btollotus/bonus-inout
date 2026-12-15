// lib/leave/promoServer.ts
// 연차 사용촉진 서버 API 공용 함수 — 서버(route.ts)에서만 import 할 것 (service_role 사용).

import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js'
import Holidays from 'date-holidays'
import {
  calcCompanyLeaveDays,
  computeRemaining,
  computeUsedMap,
} from '@/lib/leave/calcRemaining'
import { addDaysYMD } from '@/lib/leave/promotionTemplate'
import { computeReplyDeadline } from '@/lib/leave/replyDeadline'
import { utcToKSTDate } from '@/lib/utils/date'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const TOKEN_RE = /^[0-9a-f]{64}$/
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function serviceClient(): SupabaseClient {
  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  )
}

export function siteUrl(): string | null {
  const u = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/$/, '')
  return u && /^https?:\/\//.test(u) ? u : null
}

export function promoContact() {
  return {
    name: process.env.LEAVE_PROMO_CONTACT_NAME ?? null,
    phone: process.env.LEAVE_PROMO_CONTACT_PHONE ?? null,
  }
}

// timestamptz → 'YYYY-MM-DD HH:mm' (KST)
export function fmtKSTDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  return new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16)
}

export function clientMeta(req: Request): { ip: string | null; userAgent: string | null } {
  const xff = req.headers.get('x-forwarded-for')
  const ip = xff?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || null
  const ua = req.headers.get('user-agent')
  return { ip, userAgent: ua ? ua.slice(0, 500) : null }
}

// 관리자 표시용 식별값 (user_roles.email, 없으면 user id)
export async function adminLabel(sb: SupabaseClient, userId: string): Promise<string> {
  const { data } = await sb.from('user_roles').select('email').eq('user_id', userId).maybeSingle()
  return (data?.email as string | undefined) || userId
}

// ─────────────────────────────────────────────────────
// 직원 연차 현황 (lib/leave/calcRemaining.ts 로 서버에서 다시 계산)
// ─────────────────────────────────────────────────────
export type EmployeeForPromo = {
  id: string
  name: string
  email: string | null
  hire_date: string | null
  resign_date: string | null
  leave_exempt: boolean
  leave_career_start_year: number | null
  auth_user_id: string | null
}

export type LeaveStatus = {
  employee: EmployeeForPromo
  granted: number
  used: number
  remaining: number
}

function requestsFilter(emp: EmployeeForPromo): string {
  return emp.auth_user_id
    ? `employee_id.eq.${emp.id},user_id.eq.${emp.auth_user_id}`
    : `employee_id.eq.${emp.id}`
}

export async function loadEmployee(sb: SupabaseClient, employeeId: string): Promise<EmployeeForPromo | null> {
  const { data, error } = await sb
    .from('employees')
    .select('id, name, email, hire_date, resign_date, leave_exempt, leave_career_start_year, auth_user_id')
    .eq('id', employeeId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data as EmployeeForPromo | null) ?? null
}

export async function loadLeaveStatus(sb: SupabaseClient, emp: EmployeeForPromo, year: number): Promise<LeaveStatus> {
  const { data: bal, error: balErr } = await sb
    .from('leave_balance')
    .select('total_granted')
    .eq('employee_id', emp.id)
    .eq('year', year)
    .limit(1)
  if (balErr) throw new Error(balErr.message)
  const granted = bal && bal.length > 0
    ? Number(bal[0].total_granted)
    : calcCompanyLeaveDays(emp.hire_date, year, emp.leave_career_start_year)

  const { data: reqs, error: reqErr } = await sb
    .from('leave_requests')
    .select('employee_id, user_id, leave_type')
    .or(requestsFilter(emp))
    .gte('leave_date', `${year}-01-01`)
    .lte('leave_date', `${year}-12-31`)
  if (reqErr) throw new Error(reqErr.message)
  const used = computeUsedMap(reqs || [], [{ id: emp.id, auth_user_id: emp.auth_user_id }])[emp.id] ?? 0
  return { employee: emp, granted, used, remaining: computeRemaining(granted, used) }
}

// 같은 직원의 기존 leave_requests 날짜 (사용계획 중복 검사용)
export async function loadExistingLeaveDates(
  sb: SupabaseClient, emp: EmployeeForPromo, fromYmd: string, toYmd: string,
): Promise<Set<string>> {
  const { data, error } = await sb
    .from('leave_requests')
    .select('employee_id, user_id, leave_date')
    .or(requestsFilter(emp))
    .gte('leave_date', fromYmd)
    .lte('leave_date', toYmd)
  if (error) throw new Error(error.message)
  const set = new Set<string>()
  for (const r of data || []) {
    // computeUsedMap 과 같은 매핑: employee_id 우선, null 이면 user_id
    const eid = r.employee_id ?? (r.user_id === emp.auth_user_id ? emp.id : null)
    if (eid === emp.id && r.leave_date) set.add(String(r.leave_date))
  }
  return set
}

// ─────────────────────────────────────────────────────
// 공휴일 — app/leave/page.tsx:171-225 와 같은 출처(Google 공휴일 캘린더 + 수동 대체공휴일).
// 단, "창립기념일"(회사 휴일)은 법정 기한 계산에서 제외.
// Google 조회 실패 시 date-holidays("KR") 의 public 공휴일로 대체.
// ─────────────────────────────────────────────────────
const KR_HOLIDAY_CAL = 'ko.south_korea%23holiday%40group.v.calendar.google.com'

// 원본: app/leave/page.tsx:174-184
const KR_PUBLIC_HOLIDAYS = new Set([
  '새해첫날', '신정',
  '설날', '설날 연휴', '설날 전날',
  '삼일절', '어린이날', '부처님오신날',
  '현충일', '광복절', '제헌절',
  '추석', '추석 연휴', '추석 전날',
  '개천절', '한글날', '크리스마스',
  '대체 공휴일', '대체공휴일',
  '선거일', '지방선거', '대통령선거', '국회의원선거',
  '임시공휴일',
])

// 원본: app/leave/page.tsx:186-192
const MANUAL_HOLIDAYS: Record<string, string> = {
  '2026-03-02': '대체공휴일(삼일절)',
  '2026-05-25': '대체공휴일(부처님오신날)',
  '2026-08-17': '대체공휴일(광복절)',
  '2026-10-05': '대체공휴일(개천절)',
  '2027-02-09': '대체공휴일(설날)',
}

// 원본: app/leave/page.tsx:194-201
function isPublicHolidaySummary(summary: string): boolean {
  if (!summary) return false
  if (summary === '크리스마스 이브') return false
  for (const h of KR_PUBLIC_HOLIDAYS) {
    if (summary.includes(h)) return true
  }
  return false
}

export type HolidayChecker = { isHoliday: (ymd: string) => boolean; source: string }

export async function loadHolidayChecker(fromYmd: string, toYmd: string): Promise<HolidayChecker> {
  const set = new Set<string>(Object.keys(MANUAL_HOLIDAYS))
  const key = process.env.NEXT_PUBLIC_GOOGLE_CALENDAR_API_KEY ?? ''
  try {
    if (!key) throw new Error('NEXT_PUBLIC_GOOGLE_CALENDAR_API_KEY 없음')
    const timeMin = encodeURIComponent(`${fromYmd}T00:00:00+09:00`)
    const timeMax = encodeURIComponent(`${addDaysYMD(toYmd, 1)}T00:00:00+09:00`)
    const url = `https://www.googleapis.com/calendar/v3/calendars/${KR_HOLIDAY_CAL}/events?key=${key}&timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true&maxResults=100`
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) throw new Error(`Google Calendar API error: ${res.status}`)
    const data = await res.json()
    for (const item of (data.items ?? [])) {
      const dateStr = item.start?.date as string | undefined
      const summary = String(item.summary ?? '').trim()
      if (dateStr && isPublicHolidaySummary(summary)) set.add(dateStr)
    }
    return { isHoliday: (d) => set.has(d), source: 'google_calendar' }
  } catch (e) {
    console.warn('[leave-promotion] 공휴일 Google 조회 실패 → date-holidays 사용:', e instanceof Error ? e.message : e)
    const hd = new Holidays('KR')
    const y1 = Number(fromYmd.slice(0, 4))
    const y2 = Number(toYmd.slice(0, 4))
    for (let y = y1; y <= y2; y++) {
      for (const h of hd.getHolidays(y)) if (h.type === 'public') set.add(h.date.slice(0, 10))
    }
    return { isHoliday: (d) => set.has(d), source: 'date-holidays' }
  }
}

// 도달 시각 → 회신 기한 (공휴일 반영)
export async function deadlineForReceived(receivedAtISO: string): Promise<{ deadline: string; holidaySource: string }> {
  const from = utcToKSTDate(receivedAtISO)
  const checker = await loadHolidayChecker(from, addDaysYMD(from, 45))
  return { deadline: computeReplyDeadline(receivedAtISO, checker.isHoliday), holidaySource: checker.source }
}

// ─────────────────────────────────────────────────────
// PIN 확인 + 연속 실패 차단
// app/api/pii-reveal/route.ts 와 같은 방식: 최근 10분 안에서 마지막 성공(OK) 이후 실패 5회 이상이면 차단
// ─────────────────────────────────────────────────────
export const PIN_LOCK_MINUTES = 10
export const PIN_MAX_FAILS = 5

type PinAction = 'confirm' | 'reply'
type PinResult = 'OK' | 'WRONG_PIN' | 'NOT_SET' | 'LOCKED' | 'ERROR'

export async function verifyPinWithLock(
  sb: SupabaseClient,
  p: { noticeId: string; employeeId: string; pin: string; action: PinAction; ip: string | null; userAgent: string | null },
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  async function log(result: PinResult) {
    const { error } = await sb.from('leave_notice_pin_attempts').insert({
      notice_id: p.noticeId, employee_id: p.employeeId, action: p.action, result, ip: p.ip, user_agent: p.userAgent,
    })
    if (error) console.error('[leave-notice] pin_attempts insert 오류:', error.message)
    return !error
  }

  const since = new Date(Date.now() - PIN_LOCK_MINUTES * 60 * 1000).toISOString()
  const { data: recent, error: recentErr } = await sb
    .from('leave_notice_pin_attempts')
    .select('result, created_at')
    .eq('employee_id', p.employeeId)
    .in('result', ['OK', 'WRONG_PIN'])
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(50)
  if (recentErr) {
    console.error('[leave-notice] 실패 횟수 조회 오류:', recentErr.message)
    return { ok: false, status: 500, error: '확인 중 오류가 발생했습니다.' }
  }
  let fails = 0
  for (const r of recent ?? []) {
    if (r.result === 'OK') break
    fails++
  }
  if (fails >= PIN_MAX_FAILS) {
    await log('LOCKED')
    return { ok: false, status: 429, error: `PIN ${PIN_MAX_FAILS}회 실패로 ${PIN_LOCK_MINUTES}분간 차단되었습니다. 잠시 후 다시 시도하세요.` }
  }

  // service_role 전용 함수 사용(로그인 검사 없음, 비교 로직은 verify_employee_pin 과 동일)
  const { data: pinResult, error: pinErr } = await sb.rpc('verify_employee_pin_server', {
    p_employee_id: p.employeeId,
    p_pin: p.pin,
  })
  if (pinErr) {
    console.error('[leave-notice] verify_employee_pin 오류:', pinErr.message)
    await log('ERROR')
    return { ok: false, status: 500, error: 'PIN 확인 중 오류가 발생했습니다. 회사 담당자에게 문의해 주세요.' }
  }
  if (pinResult === 'NOT_SET' || pinResult === 'NOT_FOUND') {
    await log('NOT_SET')
    return { ok: false, status: 400, error: 'PIN이 설정되지 않았습니다. 회사 담당자에게 문의해 주세요.' }
  }
  if (pinResult !== 'OK') {
    await log('WRONG_PIN')
    const failsNow = fails + 1
    if (failsNow >= PIN_MAX_FAILS) {
      return { ok: false, status: 429, error: `PIN ${PIN_MAX_FAILS}회 실패로 ${PIN_LOCK_MINUTES}분간 차단되었습니다.` }
    }
    return { ok: false, status: 400, error: `PIN이 올바르지 않습니다. (남은 시도 ${PIN_MAX_FAILS - failsNow}회)` }
  }
  const logged = await log('OK')
  if (!logged) return { ok: false, status: 500, error: '확인 기록 저장에 실패했습니다. 다시 시도해 주세요.' }
  return { ok: true }
}

// ─────────────────────────────────────────────────────
// 메일 발송 — app/api/send-payroll-email/route.ts 와 같은 Resend fetch 방식
// ─────────────────────────────────────────────────────
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// 일반 텍스트 본문 → HTML (줄바꿈 유지, 링크는 버튼으로)
export function textToHtml(text: string, linkUrl: string, linkLabel: string): string {
  const lines = text.split('\n').map((line) => {
    if (line.includes(linkUrl)) {
      return `<div style="margin:16px 0;"><a href="${escapeHtml(linkUrl)}" style="display:inline-block;background:#1a3a6b;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;">${escapeHtml(linkLabel)}</a><div style="font-size:11px;color:#888;margin-top:6px;word-break:break-all;">${escapeHtml(linkUrl)}</div></div>`
    }
    return line === '' ? '<br>' : `<div>${escapeHtml(line)}</div>`
  })
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f5f7fa;font-family:'Malgun Gothic','맑은 고딕',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f7fa;padding:32px 0;"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr><td style="padding:28px 32px;font-size:14px;color:#222;line-height:1.7;">${lines.join('\n')}</td></tr>
    </table>
  </td></tr></table>
</body></html>`
}

export async function sendResendEmail(p: { to: string; subject: string; text: string; html: string }):
  Promise<{ ok: true; id: string | null } | { ok: false; error: string }> {
  const apiKey = process.env.RESEND_API_KEY
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'BONUSMATE HR <noreply@bonusmate.co.kr>'
  if (!apiKey) return { ok: false, error: 'RESEND_API_KEY 환경변수가 설정되지 않았습니다.' }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: fromEmail, to: [p.to], subject: p.subject, text: p.text, html: p.html }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) return { ok: false, error: String((data as any)?.message || `Resend 발송 실패 (${res.status})`) }
    return { ok: true, id: ((data as any)?.id as string | undefined) ?? null }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Resend 호출 오류' }
  }
}

// 통보 행 공통 select 컬럼
export const NOTICE_COLUMNS =
  'id, employee_id, leave_year, stage, mode, remaining_days, reply_deadline, email_to, email_subject, email_body, sent_at, send_status, confirm_token, confirmed_at, received_at, received_via, paper_delivered_at, parent_notice_id'

export type NoticeRecord = {
  id: string
  employee_id: string
  leave_year: number
  stage: number
  mode: 'legal' | 'test'
  remaining_days: number
  reply_deadline: string | null
  email_to: string
  email_subject: string
  email_body: string
  sent_at: string | null
  send_status: string
  confirm_token: string
  confirmed_at: string | null
  received_at: string | null
  received_via: string | null
  paper_delivered_at: string | null
  parent_notice_id: string | null
}

// received_at 이 비어 있을 때만 도달 확정 + 회신 기한 기록 (조건부 update 로 중복 기록 방지)
export async function markReceivedIfEmpty(
  sb: SupabaseClient, noticeId: string, receivedAtISO: string, via: 'pin_confirm' | 'paper',
): Promise<{ updated: boolean; deadline: string | null; holidaySource: string | null; error?: string }> {
  const { deadline, holidaySource } = await deadlineForReceived(receivedAtISO)
  const { data, error } = await sb
    .from('leave_promotion_notices')
    .update({ received_at: receivedAtISO, received_via: via, reply_deadline: deadline })
    .eq('id', noticeId)
    .is('received_at', null)
    .select('id')
  if (error) return { updated: false, deadline: null, holidaySource: null, error: error.message }
  return { updated: (data?.length ?? 0) > 0, deadline, holidaySource }
}
