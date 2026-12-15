// app/api/leave-notice/[token]/reply/route.ts
// 공개 API (로그인 없음, 토큰 필수) — PIN 재확인 후 연차 사용계획 제출
// - 수령 확인(confirmed_at) 후에만 가능, 1차 통보(stage=1)만
// - 검증은 lib/leave/planValidation.ts (관리자 대리 등록과 동일)
// - leave_promotion_replies 에 추가만 (submitted_via='link'). 여러 번 제출하면 가장 최근 것이 현재 계획.

import { NextResponse } from 'next/server'
import { todayKST } from '@/lib/utils/date'
import { parsePlan, sumPlanDays, validatePlan } from '@/lib/leave/planValidation'
import {
  NOTICE_COLUMNS, TOKEN_RE, clientMeta, loadEmployee, loadExistingLeaveDates, loadHolidayChecker, loadLeaveStatus,
  serviceClient, verifyPinWithLock, type NoticeRecord,
} from '@/lib/leave/promoServer'

export const dynamic = 'force-dynamic'

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  if (!TOKEN_RE.test(token)) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })

  const body = await req.json().catch(() => null)
  const pin = String(body?.pin ?? '')
  const note = String(body?.note ?? '').trim()
  const plan = parsePlan(body?.plan)
  if (!pin || pin.length > 20) return NextResponse.json({ ok: false, error: 'PIN을 입력해 주세요.' }, { status: 400 })
  if (!plan) return NextResponse.json({ ok: false, error: '사용계획 형식이 올바르지 않습니다.' }, { status: 400 })
  if (note.length > 500) return NextResponse.json({ ok: false, error: '메모는 500자 이내로 입력해 주세요.' }, { status: 400 })

  const sb = serviceClient()
  const today = todayKST()
  try {
    const { data, error } = await sb
      .from('leave_promotion_notices')
      .select(NOTICE_COLUMNS)
      .eq('confirm_token', token)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    const notice = data as unknown as NoticeRecord

    if (notice.stage !== 1) return NextResponse.json({ ok: false, error: '사용계획을 제출할 수 없는 통보입니다.' }, { status: 400 })
    if (!notice.confirmed_at) return NextResponse.json({ ok: false, error: '먼저 통보 내용 수령 확인을 해 주세요.' }, { status: 400 })

    const emp = await loadEmployee(sb, notice.employee_id)
    if (!emp) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })

    // 입력값 검증을 PIN 확인보다 먼저 해서, 형식 오류로 PIN 시도 횟수가 쌓이지 않게 한다
    const status = await loadLeaveStatus(sb, emp, notice.leave_year)
    const existing = await loadExistingLeaveDates(sb, emp, today, `${notice.leave_year}-12-31`)
    const holidays = await loadHolidayChecker(today, `${notice.leave_year}-12-31`)
    const errors = validatePlan(plan, { today, leaveYear: notice.leave_year, remainingDays: status.remaining, existingDates: existing, isHoliday: holidays.isHoliday })
    if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })

    const meta = clientMeta(req)
    const pinCheck = await verifyPinWithLock(sb, {
      noticeId: notice.id, employeeId: notice.employee_id, pin, action: 'reply', ip: meta.ip, userAgent: meta.userAgent,
    })
    if (!pinCheck.ok) return NextResponse.json({ ok: false, error: pinCheck.error }, { status: pinCheck.status })

    const { data: ins, error: insErr } = await sb
      .from('leave_promotion_replies')
      .insert({
        notice_id: notice.id,
        employee_id: emp.id,
        plan,
        plan_days: sumPlanDays(plan),
        submitted_via: 'link',
        note: note || null,
      })
      .select('id')
      .single()
    if (insErr || !ins) throw new Error(insErr?.message || '사용계획 저장 실패')

    return NextResponse.json({ ok: true, plan_days: sumPlanDays(plan) })
  } catch (e) {
    console.error('[leave-notice reply] 오류:', e)
    return NextResponse.json({ ok: false, error: '처리 중 오류가 발생했습니다.' }, { status: 500 })
  }
}
