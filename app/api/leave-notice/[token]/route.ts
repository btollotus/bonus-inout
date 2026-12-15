// app/api/leave-notice/[token]/route.ts
// 공개 API (로그인 없음, 토큰 필수) — 연차 사용촉진 통보 조회
// 반환: 통보 본문, 직원 이름, 도달 여부, 회신 기한, 제출한 계획, 현재 잔여일(본인 것만).
// 다른 직원 정보·이메일 주소·급여 정보는 반환하지 않는다.
// ※ 링크를 여는 것(GET)만으로는 어떤 확인 처리도 하지 않는다.

import { NextResponse } from 'next/server'
import { todayKST } from '@/lib/utils/date'
import {
  NOTICE_COLUMNS, TOKEN_RE, fmtKSTDateTime, loadEmployee, loadLeaveStatus, serviceClient,
  type NoticeRecord,
} from '@/lib/leave/promoServer'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  if (!TOKEN_RE.test(token)) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404, headers: NO_STORE })

  const sb = serviceClient()
  try {
    const { data, error } = await sb
      .from('leave_promotion_notices')
      .select(NOTICE_COLUMNS)
      .eq('confirm_token', token)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404, headers: NO_STORE })
    const notice = data as unknown as NoticeRecord

    const emp = await loadEmployee(sb, notice.employee_id)
    if (!emp) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404, headers: NO_STORE })
    const status = await loadLeaveStatus(sb, emp, notice.leave_year)

    const { data: replies, error: repErr } = await sb
      .from('leave_promotion_replies')
      .select('plan, plan_days, submitted_via, submitted_at')
      .eq('notice_id', notice.id)
      .order('submitted_at', { ascending: false })
      .limit(1)
    if (repErr) throw new Error(repErr.message)
    const latest = replies?.[0] ?? null

    return NextResponse.json({
      ok: true,
      notice: {
        mode: notice.mode,
        stage: notice.stage,
        leave_year: notice.leave_year,
        employee_name: emp.name,
        email_subject: notice.email_subject,
        email_body: notice.email_body,
        sent_at: fmtKSTDateTime(notice.sent_at),
        received: !!notice.received_at,
        received_at: fmtKSTDateTime(notice.received_at),
        received_via: notice.received_via,
        confirmed_at: fmtKSTDateTime(notice.confirmed_at),
        reply_deadline: notice.reply_deadline,
        current_remaining: status.remaining,
      },
      latest_plan: latest ? {
        plan: latest.plan,
        plan_days: Number(latest.plan_days),
        submitted_via: latest.submitted_via,
        submitted_at: fmtKSTDateTime(latest.submitted_at),
      } : null,
      today: todayKST(),
    }, { headers: NO_STORE })
  } catch (e) {
    console.error('[leave-notice GET] 오류:', e)
    return NextResponse.json({ ok: false, error: '조회 중 오류가 발생했습니다.' }, { status: 500, headers: NO_STORE })
  }
}
