// lib/leave/stage1Send.ts
// 연차 사용촉진 1차 촉구 발송 공용 로직 (서버 전용)
// - app/api/leave-promotion/send/route.ts (관리자 수동 발송) 와
//   app/api/cron/leave-promotion-stage1/route.ts (7/1~7/10 자동 발송) 가 같은 검증·발송 순서를 쓰도록 분리.
// - 내용은 기존 send/route.ts 의 legal 검증·기존 통보 조회·insert(pending) → Resend → sent/failed 기록을 그대로 옮긴 것.

import type { SupabaseClient } from '@supabase/supabase-js'
import { randomBytes } from 'crypto'
import { isEmployed } from '@/lib/leave/calcRemaining'
import { buildStage1Email } from '@/lib/leave/promotionTemplate'
import {
  type EmployeeForPromo, type LeaveStatus,
  promoContact, sendResendEmail, textToHtml,
} from '@/lib/leave/promoServer'

const LINK_LABEL = '통보 내용 확인 및 사용계획 제출'

// 법정(legal) 1차 발송 조건 — 기존 send/route.ts 와 같은 문구·순서
export function legalStage1Errors(emp: EmployeeForPromo, status: LeaveStatus, leaveYear: number, today: string): string[] {
  const errors: string[] = []
  if (today < `${leaveYear}-07-01` || today > `${leaveYear}-07-10`) {
    errors.push(`법정 1차 촉구 기간(${leaveYear}-07-01 ~ ${leaveYear}-07-10)이 아닙니다. (오늘 ${today})`)
  }
  if (!isEmployed(emp.resign_date, today)) errors.push('재직 중인 직원이 아닙니다.')
  if (emp.leave_exempt) errors.push('연차 적용 제외(leave_exempt) 직원입니다.')
  if (!emp.email?.trim()) errors.push('직원 이메일이 없습니다.')
  if (!(status.remaining > 0)) errors.push(`잔여 연차가 없습니다. (잔여 ${status.remaining}일)`)
  return errors
}

export type PrevLegalStage1 = {
  id: string
  parent_notice_id: string | null
  received_at: string | null
  created_at: string
  send_status: string
}

// 같은 직원·연도의 legal 1차 통보 (created_at 오름차순)
export async function loadPrevLegalStage1(sb: SupabaseClient, employeeId: string, leaveYear: number): Promise<PrevLegalStage1[]> {
  const { data, error } = await sb
    .from('leave_promotion_notices')
    .select('id, parent_notice_id, received_at, created_at, send_status')
    .eq('employee_id', employeeId).eq('leave_year', leaveYear).eq('stage', 1).eq('mode', 'legal')
    .order('created_at', { ascending: true })
  if (error) throw new Error(error.message)
  return (data || []) as PrevLegalStage1[]
}

// 재발송 연결 대상: 최초 통보(parent 없음), 없으면 가장 오래된 행
export function rootNoticeId(prev: PrevLegalStage1[]): string | null {
  const root = prev.find((n) => !n.parent_notice_id) ?? prev[0]
  return root?.id ?? null
}

export type SendStage1Result =
  | { ok: true; noticeId: string; messageId: string | null; resultSaved: boolean }
  | { ok: false; noticeId: string; error: string; resultSaved: boolean }

// insert(pending) → Resend 발송 → sent/failed 기록
// insert 실패는 throw (기존 동작과 동일), 발송 실패는 { ok:false } 로 반환
export async function sendStage1Notice(sb: SupabaseClient, p: {
  emp: EmployeeForPromo
  status: LeaveStatus
  leaveYear: number
  mode: 'legal' | 'test'
  to: string
  sentBy: string
  parentNoticeId: string | null
  today: string
  base: string
  logTag: string
}): Promise<SendStage1Result> {
  const token = randomBytes(32).toString('hex')
  const confirmUrl = `${p.base}/leave-notice/${token}`
  const mail = buildStage1Email({
    name: p.emp.name,
    year: p.leaveYear,
    baseDate: p.today,
    grantedDays: p.status.granted,
    usedDays: p.status.used,
    remainingDays: p.status.remaining,
    confirmUrl,
    contact: promoContact(),
  })
  const subject = p.mode === 'test' ? `[테스트] ${mail.subject}` : mail.subject

  // 1) pending 행 기록
  const { data: inserted, error: insErr } = await sb
    .from('leave_promotion_notices')
    .insert({
      employee_id: p.emp.id,
      leave_year: p.leaveYear,
      stage: 1,
      mode: p.mode,
      remaining_days: p.status.remaining,
      email_to: p.to,
      email_subject: subject,
      email_body: mail.body,
      send_status: 'pending',
      confirm_token: token,
      sent_by: p.sentBy,
      parent_notice_id: p.parentNoticeId,
    })
    .select('id')
    .single()
  if (insErr || !inserted) throw new Error(insErr?.message || '통보 기록 저장 실패')

  // 2) 발송
  const sent = await sendResendEmail({ to: p.to, subject, text: mail.body, html: textToHtml(mail.body, confirmUrl, LINK_LABEL) })

  // 3) 결과 기록
  const update = sent.ok
    ? { send_status: 'sent', sent_at: new Date().toISOString(), provider_message_id: sent.id, send_error: null }
    : { send_status: 'failed', send_error: sent.error.slice(0, 1000) }
  const { error: updErr } = await sb.from('leave_promotion_notices').update(update).eq('id', inserted.id)
  if (updErr) console.error(`[${p.logTag}] 결과 기록 오류:`, updErr.message)

  return sent.ok
    ? { ok: true, noticeId: inserted.id, messageId: sent.id, resultSaved: !updErr }
    : { ok: false, noticeId: inserted.id, error: sent.error, resultSaved: !updErr }
}
