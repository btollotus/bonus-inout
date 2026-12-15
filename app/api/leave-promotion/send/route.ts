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
import { randomBytes } from 'crypto'
import { requireAdmin } from '@/lib/auth/require-admin'
import { todayKST } from '@/lib/utils/date'
import { isEmployed } from '@/lib/leave/calcRemaining'
import { buildStage1Email } from '@/lib/leave/promotionTemplate'
import {
  EMAIL_RE, UUID_RE, adminLabel, loadEmployee, loadLeaveStatus, promoContact,
  sendResendEmail, serviceClient, siteUrl, textToHtml,
} from '@/lib/leave/promoServer'

const LINK_LABEL = '통보 내용 확인 및 사용계획 제출'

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
      const errors: string[] = []
      if (today < `${leaveYear}-07-01` || today > `${leaveYear}-07-10`) {
        errors.push(`법정 1차 촉구 기간(${leaveYear}-07-01 ~ ${leaveYear}-07-10)이 아닙니다. (오늘 ${today})`)
      }
      if (!isEmployed(emp.resign_date, today)) errors.push('재직 중인 직원이 아닙니다.')
      if (emp.leave_exempt) errors.push('연차 적용 제외(leave_exempt) 직원입니다.')
      if (!emp.email?.trim()) errors.push('직원 이메일이 없습니다.')
      if (!(status.remaining > 0)) errors.push(`잔여 연차가 없습니다. (잔여 ${status.remaining}일)`)
      if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })

      // 기존 legal 1차 통보 확인 → 도달 건이 있으면 거부, 없으면 최초 통보에 연결(재발송)
      const { data: prev, error: prevErr } = await sb
        .from('leave_promotion_notices')
        .select('id, parent_notice_id, received_at, created_at')
        .eq('employee_id', emp.id).eq('leave_year', leaveYear).eq('stage', 1).eq('mode', 'legal')
        .order('created_at', { ascending: true })
      if (prevErr) throw new Error(prevErr.message)
      if ((prev || []).some((n) => n.received_at)) {
        return NextResponse.json({ ok: false, error: '이미 도달(수령 확인 또는 종이 교부)된 1차 통보가 있습니다.' }, { status: 400 })
      }
      const root = (prev || []).find((n) => !n.parent_notice_id) ?? (prev || [])[0]
      parentNoticeId = root?.id ?? null
    }

    const token = randomBytes(32).toString('hex')
    const confirmUrl = `${base}/leave-notice/${token}`
    const mail = buildStage1Email({
      name: emp.name,
      year: leaveYear,
      baseDate: today,
      grantedDays: status.granted,
      usedDays: status.used,
      remainingDays: status.remaining,
      confirmUrl,
      contact: promoContact(),
    })
    const subject = mode === 'test' ? `[테스트] ${mail.subject}` : mail.subject
    const to = mode === 'test' ? testEmail : emp.email!.trim()
    const sentBy = await adminLabel(sb, auth.userId)

    // 1) pending 행 기록
    const { data: inserted, error: insErr } = await sb
      .from('leave_promotion_notices')
      .insert({
        employee_id: emp.id,
        leave_year: leaveYear,
        stage: 1,
        mode,
        remaining_days: status.remaining,
        email_to: to,
        email_subject: subject,
        email_body: mail.body,
        send_status: 'pending',
        confirm_token: token,
        sent_by: sentBy,
        parent_notice_id: parentNoticeId,
      })
      .select('id')
      .single()
    if (insErr || !inserted) throw new Error(insErr?.message || '통보 기록 저장 실패')

    // 2) 발송
    const sent = await sendResendEmail({ to, subject, text: mail.body, html: textToHtml(mail.body, confirmUrl, LINK_LABEL) })

    // 3) 결과 기록
    const update = sent.ok
      ? { send_status: 'sent', sent_at: new Date().toISOString(), provider_message_id: sent.id, send_error: null }
      : { send_status: 'failed', send_error: sent.error.slice(0, 1000) }
    const { error: updErr } = await sb.from('leave_promotion_notices').update(update).eq('id', inserted.id)
    if (updErr) console.error('[leave-promotion/send] 결과 기록 오류:', updErr.message)

    if (!sent.ok) {
      return NextResponse.json({ ok: false, notice_id: inserted.id, error: `메일 발송 실패: ${sent.error}` }, { status: 502 })
    }
    return NextResponse.json({
      ok: true, notice_id: inserted.id, mode, to, message_id: sent.id, resend: !!parentNoticeId,
      result_saved: !updErr,
    })
  } catch (e) {
    console.error('[leave-promotion/send] 오류:', e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : '서버 오류' }, { status: 500 })
  }
}
