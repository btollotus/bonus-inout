// app/api/leave-promotion/admin-reply/route.ts
// 직원이 종이·구두로 낸 연차 사용계획을 관리자가 대신 등록 (ADMIN 전용)
//
// 입력: { notice_id, plan: [{date, unit}], note? }
// - 대상 통보는 1차(stage=1)이고 도달(received_at)된 건이어야 함
// - 검증은 lib/leave/planValidation.ts (직원 링크 제출과 동일)
// - leave_promotion_replies 에 추가만 (submitted_via='admin_entry')

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/require-admin'
import { todayKST } from '@/lib/utils/date'
import { parsePlan, sumPlanDays, validatePlan } from '@/lib/leave/planValidation'
import {
  UUID_RE, adminLabel, loadEmployee, loadExistingLeaveDates, loadHolidayChecker, loadLeaveStatus, serviceClient,
} from '@/lib/leave/promoServer'

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })

  const body = await req.json().catch(() => null)
  const noticeId = String(body?.notice_id ?? '')
  const note = String(body?.note ?? '').trim()
  const plan = parsePlan(body?.plan)

  if (!UUID_RE.test(noticeId)) return NextResponse.json({ ok: false, error: '잘못된 요청입니다.' }, { status: 400 })
  if (!plan) return NextResponse.json({ ok: false, error: '사용계획 형식이 올바르지 않습니다.' }, { status: 400 })
  if (note.length > 500) return NextResponse.json({ ok: false, error: '메모는 500자 이내로 입력해 주세요.' }, { status: 400 })

  const sb = serviceClient()
  const today = todayKST()
  try {
    const { data: notice, error } = await sb
      .from('leave_promotion_notices')
      .select('id, employee_id, leave_year, stage, received_at')
      .eq('id', noticeId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!notice) return NextResponse.json({ ok: false, error: '통보 기록을 찾을 수 없습니다.' }, { status: 404 })
    if (notice.stage !== 1) return NextResponse.json({ ok: false, error: '1차 촉구 통보에만 사용계획을 등록할 수 있습니다.' }, { status: 400 })
    if (!notice.received_at) {
      return NextResponse.json({ ok: false, error: '도달(수령 확인 또는 종이 교부)되지 않은 통보입니다.' }, { status: 400 })
    }

    const emp = await loadEmployee(sb, notice.employee_id)
    if (!emp) return NextResponse.json({ ok: false, error: '직원을 찾을 수 없습니다.' }, { status: 400 })
    const status = await loadLeaveStatus(sb, emp, notice.leave_year)
    const existing = await loadExistingLeaveDates(sb, emp, today, `${notice.leave_year}-12-31`)
    const holidays = await loadHolidayChecker(today, `${notice.leave_year}-12-31`)
    const errors = validatePlan(plan, { today, leaveYear: notice.leave_year, remainingDays: status.remaining, existingDates: existing, isHoliday: holidays.isHoliday })
    if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })

    const by = await adminLabel(sb, auth.userId)
    const { data: ins, error: insErr } = await sb
      .from('leave_promotion_replies')
      .insert({
        notice_id: notice.id,
        employee_id: emp.id,
        plan,
        plan_days: sumPlanDays(plan),
        submitted_via: 'admin_entry',
        note: `[대리등록: ${by}]${note ? ' ' + note : ''}`,
      })
      .select('id')
      .single()
    if (insErr || !ins) throw new Error(insErr?.message || '사용계획 저장 실패')

    return NextResponse.json({ ok: true, reply_id: ins.id, plan_days: sumPlanDays(plan) })
  } catch (e) {
    console.error('[leave-promotion/admin-reply] 오류:', e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : '서버 오류' }, { status: 500 })
  }
}
