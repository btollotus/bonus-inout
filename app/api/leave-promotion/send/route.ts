// app/api/leave-promotion/send/route.ts
// 연차 사용촉진 1차 촉구 발송 (ADMIN 전용)
//
// 입력: { employee_id, leave_year, mode: 'legal'|'test', test_email? }
// - legal: 법정 기간(7/1~7/10, KST)·재직·leave_exempt=false·email 있음·잔여>0 을 서버에서 검증
//          같은 직원·연도의 legal 1차 통보가 이미 있으면 재발송으로 보고 최초 통보(parent_notice_id)에 연결.
//          이미 도달(received_at)한 통보가 있으면 거부.
// - test : 기간 제한 없음, test_email 로만 발송 (직원에게 절대 발송하지 않음), 제목 앞 [테스트]
// 순서: notices insert(pending) → Resend 발송 → sent/failed 업데이트
// created_at 은 DB default. reply_deadline 은 도달 확정 시 계산하므로 여기서 채우지 않는다.

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/require-admin'
import { todayKST } from '@/lib/utils/date'
import {
  EMAIL_RE, UUID_RE, adminLabel, loadEmployee, loadLeaveStatus, serviceClient, siteUrl,
} from '@/lib/leave/promoServer'
// 검증·발송 순서는 자동 발송(cron)과 공용 — lib/leave/stage1Send.ts
import { legalStage1Errors, loadPrevLegalStage1, rootNoticeId, sendStage1Notice } from '@/lib/leave/stage1Send'

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })

  const body = await req.json().catch(() => null)
  const employeeId = String(body?.employee_id ?? '')
  const leaveYear = Number(body?.leave_year)
  const mode = String(body?.mode ?? '')
  const testEmail = String(body?.test_email ?? '').trim()

  if (!UUID_RE.test(employeeId) || !Number.isInteger(leaveYear) || leaveYear < 2000 || leaveYear > 2100) {
    return NextResponse.json({ ok: false, error: '잘못된 요청입니다.' }, { status: 400 })
  }
  if (mode !== 'legal' && mode !== 'test') {
    return NextResponse.json({ ok: false, error: 'mode 는 legal 또는 test 여야 합니다.' }, { status: 400 })
  }
  if (mode === 'test' && (!testEmail || !EMAIL_RE.test(testEmail) || testEmail.length > 200)) {
    return NextResponse.json({ ok: false, error: '테스트 발송은 받을 이메일(test_email)이 필요합니다.' }, { status: 400 })
  }

  const base = siteUrl()
  if (!base) return NextResponse.json({ ok: false, error: 'NEXT_PUBLIC_SITE_URL 환경변수가 올바르지 않습니다.' }, { status: 500 })

  const sb = serviceClient()
  const today = todayKST()

  try {
    const emp = await loadEmployee(sb, employeeId)
    if (!emp) return NextResponse.json({ ok: false, error: '직원을 찾을 수 없습니다.' }, { status: 400 })
    const status = await loadLeaveStatus(sb, emp, leaveYear)

    let parentNoticeId: string | null = null
    if (mode === 'legal') {
      const errors = legalStage1Errors(emp, status, leaveYear, today)
      if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })

      // 기존 legal 1차 통보 확인 → 도달 건이 있으면 거부, 없으면 최초 통보에 연결(재발송)
      const prev = await loadPrevLegalStage1(sb, emp.id, leaveYear)
      if (prev.some((n) => n.received_at)) {
        return NextResponse.json({ ok: false, error: '이미 도달(수령 확인 또는 종이 교부)된 1차 통보가 있습니다.' }, { status: 400 })
      }
      parentNoticeId = rootNoticeId(prev)
    }

    const to = mode === 'test' ? testEmail : emp.email!.trim()
    const sentBy = await adminLabel(sb, auth.userId)

    // pending 기록 → 발송 → 결과 기록 (lib/leave/stage1Send.ts)
    const sent = await sendStage1Notice(sb, {
      emp, status, leaveYear, mode, to, sentBy, parentNoticeId, today, base, logTag: 'leave-promotion/send',
    })

    if (!sent.ok) {
      return NextResponse.json({ ok: false, notice_id: sent.noticeId, error: `메일 발송 실패: ${sent.error}` }, { status: 502 })
    }
    return NextResponse.json({
      ok: true, notice_id: sent.noticeId, mode, to, message_id: sent.messageId, resend: !!parentNoticeId,
      result_saved: sent.resultSaved,
    })
  } catch (e) {
    console.error('[leave-promotion/send] 오류:', e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : '서버 오류' }, { status: 500 })
  }
}
