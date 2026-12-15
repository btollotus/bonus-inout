// app/api/leave-promotion/send-stage2/route.ts
// 연차 사용촉진 2차 — 회사 사용일 지정 통보 발송 (ADMIN 전용, 근로기준법 제61조 제1항 제2호)
//
// 입력: { stage1_notice_id, plan: [{date, unit}] }
// - mode 는 1차 통보의 mode 를 따른다 (test 1차 → test 2차, 받는 메일은 1차의 email_to)
// - legal: 1차 sent+도달, 회신 기한 경과, 오늘 ≤ {연도}-10-31, 같은 체인 2차 미발송, 재직·leave_exempt=false·email 있음
// - test : 위 날짜·재직·제외·이메일 조건 생략 (1차 sent+도달, 2차 미발송, 아래 공통 검증은 동일)
// - 공통: 미지정 > 0, 합계 = 미지정, 날짜 = 내일 ~ 연도 말, 토·일·공휴일 불가,
//         기존 leave_requests·직원 사용계획 날짜와 중복 불가, 같은 날짜 중복 불가
// 순서: notices insert(stage=2, pending) → Resend → sent/failed. 2차는 reply_deadline 을 계산하지 않는다.

import { NextResponse } from 'next/server'
import { randomBytes } from 'crypto'
import { requireAdmin } from '@/lib/auth/require-admin'
import { todayKST, utcToKSTDate } from '@/lib/utils/date'
import { isEmployed } from '@/lib/leave/calcRemaining'
import { buildStage2Email } from '@/lib/leave/promotionTemplate'
import { parsePlan, sumPlanDays, validatePlan } from '@/lib/leave/planValidation'
import { computeUnassigned, stage2Blockers, validateStage2Extra } from '@/lib/leave/stage2'
import { loadStage1Context } from '@/lib/leave/stage2Server'
import {
  UUID_RE, adminLabel, loadEmployee, loadExistingLeaveDates, loadHolidayChecker, loadLeaveStatus,
  promoContact, sendResendEmail, serviceClient, siteUrl, textToHtml,
} from '@/lib/leave/promoServer'

const LINK_LABEL = '통보 내용 수령 확인'

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })

  const body = await req.json().catch(() => null)
  const stage1NoticeId = String(body?.stage1_notice_id ?? '')
  const plan = parsePlan(body?.plan)
  if (!UUID_RE.test(stage1NoticeId)) return NextResponse.json({ ok: false, error: '잘못된 요청입니다.' }, { status: 400 })
  if (!plan) return NextResponse.json({ ok: false, error: '지정 사용일 형식이 올바르지 않습니다.' }, { status: 400 })

  const base = siteUrl()
  if (!base) return NextResponse.json({ ok: false, error: 'NEXT_PUBLIC_SITE_URL 환경변수가 올바르지 않습니다.' }, { status: 500 })

  const sb = serviceClient()
  const today = todayKST()

  try {
    const ctx = await loadStage1Context(sb, stage1NoticeId)
    if (!ctx) return NextResponse.json({ ok: false, error: '1차 통보를 찾을 수 없습니다.' }, { status: 404 })
    const mode = ctx.notice.mode
    const year = ctx.notice.leave_year
    const yearEnd = `${year}-12-31`

    const emp = await loadEmployee(sb, ctx.notice.employee_id)
    if (!emp) return NextResponse.json({ ok: false, error: '직원을 찾을 수 없습니다.' }, { status: 400 })
    const status = await loadLeaveStatus(sb, emp, year)
    const existing = await loadExistingLeaveDates(sb, emp, today, yearEnd)
    const un = computeUnassigned({ remaining: status.remaining, latestPlan: ctx.latestPlan, today, existingDates: existing })

    // 발송 가능 여부
    const blockers = stage2Blockers({
      mode,
      today,
      leaveYear: year,
      received: ctx.received,
      chainHasSent: !!ctx.firstSent,
      stage2AlreadySent: ctx.stage2.some((s) => s.mode === mode && s.send_status === 'sent'),
      employed: isEmployed(emp.resign_date, today),
      leaveExempt: !!emp.leave_exempt,
      hasEmail: !!emp.email?.trim(),
      unassigned: un.unassigned,
    })
    if (blockers.length) return NextResponse.json({ ok: false, error: blockers.join(' / '), errors: blockers }, { status: 400 })

    // 지정안 검증 (공통)
    const holidays = await loadHolidayChecker(today, yearEnd)
    const employeePlanDates = new Set((ctx.latestPlan ?? []).map((p) => p.date))
    const errors = [
      ...validatePlan(plan, {
        today, leaveYear: year, remainingDays: un.unassigned, existingDates: existing, isHoliday: holidays.isHoliday,
      }),
      ...validateStage2Extra(plan, { employeePlanDates, unassigned: un.unassigned }),
    ]
    if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })

    // 재발송(이전 2차가 failed/pending)이면 최초 2차에 연결
    const prevStage2 = ctx.stage2.filter((s) => s.mode === mode)
    const parentNoticeId = prevStage2.length ? (prevStage2.find((s) => !s.parent_notice_id)?.id ?? prevStage2[0].id) : null

    const token = randomBytes(32).toString('hex')
    const confirmUrl = `${base}/leave-notice/${token}`
    const stage1Date = ctx.firstSent?.sent_at
      ? utcToKSTDate(ctx.firstSent.sent_at)
      : utcToKSTDate(ctx.received!.received_at!)
    const designatedDays = sumPlanDays(plan)
    const mail = buildStage2Email({
      name: emp.name,
      year,
      stage1Date,
      remainingDays: status.remaining,
      employeeDesignatedDays: un.employeeDesignated,
      designatedDays,
      plan,
      confirmUrl,
      contact: promoContact(),
    })
    const subject = mode === 'test' ? `[테스트] ${mail.subject}` : mail.subject
    // test 는 1차 통보의 받는 메일 그대로 (직원에게 발송하지 않음)
    const to = mode === 'test' ? ctx.notice.email_to : emp.email!.trim()
    const sentBy = await adminLabel(sb, auth.userId)

    const { data: inserted, error: insErr } = await sb
      .from('leave_promotion_notices')
      .insert({
        employee_id: emp.id,
        leave_year: year,
        stage: 2,
        mode,
        remaining_days: status.remaining,
        unassigned_days: un.unassigned,
        designated_plan: plan,
        designated_days: designatedDays,
        designated_dates: plan.map((p) => p.date),
        stage1_notice_id: ctx.received!.id,
        parent_notice_id: parentNoticeId,
        email_to: to,
        email_subject: subject,
        email_body: mail.body,
        send_status: 'pending',
        confirm_token: token,
        sent_by: sentBy,
      })
      .select('id')
      .single()
    if (insErr || !inserted) throw new Error(insErr?.message || '통보 기록 저장 실패')

    const sent = await sendResendEmail({ to, subject, text: mail.body, html: textToHtml(mail.body, confirmUrl, LINK_LABEL) })
    const update = sent.ok
      ? { send_status: 'sent', sent_at: new Date().toISOString(), provider_message_id: sent.id, send_error: null }
      : { send_status: 'failed', send_error: sent.error.slice(0, 1000) }
    const { error: updErr } = await sb.from('leave_promotion_notices').update(update).eq('id', inserted.id)
    if (updErr) console.error('[leave-promotion/send-stage2] 결과 기록 오류:', updErr.message)

    if (!sent.ok) {
      return NextResponse.json({ ok: false, notice_id: inserted.id, error: `메일 발송 실패: ${sent.error}` }, { status: 502 })
    }
    return NextResponse.json({
      ok: true, notice_id: inserted.id, mode, to, message_id: sent.id,
      designated_days: designatedDays, unassigned: un.unassigned, resend: !!parentNoticeId, result_saved: !updErr,
    })
  } catch (e) {
    console.error('[leave-promotion/send-stage2] 오류:', e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : '서버 오류' }, { status: 500 })
  }
}
