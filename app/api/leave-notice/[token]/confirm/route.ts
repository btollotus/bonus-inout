// app/api/leave-notice/[token]/confirm/route.ts
// 공개 API (로그인 없음, 토큰 필수) — 본인 PIN 으로 통보 수령 확인
// - employee_id 는 토큰의 통보 행에서 가져온다 (입력받지 않음)
// - 이미 확인한 경우 재기록하지 않는다 (confirmed_at IS NULL 조건부 update)
// - received_at 이 비어 있으면 confirmed_at 으로 도달 확정(received_via='pin_confirm') + 회신 기한 계산

import { NextResponse } from 'next/server'
import {
  NOTICE_COLUMNS, TOKEN_RE, clientMeta, fmtKSTDateTime, markReceivedIfEmpty, serviceClient,
  verifyPinWithLock, type NoticeRecord,
} from '@/lib/leave/promoServer'
import { markReceivedOnlyIfEmpty } from '@/lib/leave/stage2Server'

export const dynamic = 'force-dynamic'

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  if (!TOKEN_RE.test(token)) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })

  const body = await req.json().catch(() => null)
  const pin = String(body?.pin ?? '')
  if (!pin || pin.length > 20) return NextResponse.json({ ok: false, error: 'PIN을 입력해 주세요.' }, { status: 400 })

  const sb = serviceClient()
  try {
    const { data, error } = await sb
      .from('leave_promotion_notices')
      .select(NOTICE_COLUMNS)
      .eq('confirm_token', token)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    const notice = data as unknown as NoticeRecord

    if (notice.confirmed_at) {
      return NextResponse.json({ ok: true, already: true, confirmed_at: fmtKSTDateTime(notice.confirmed_at), reply_deadline: notice.reply_deadline })
    }

    const meta = clientMeta(req)
    const pinCheck = await verifyPinWithLock(sb, {
      noticeId: notice.id, employeeId: notice.employee_id, pin, action: 'confirm', ip: meta.ip, userAgent: meta.userAgent,
    })
    if (!pinCheck.ok) return NextResponse.json({ ok: false, error: pinCheck.error }, { status: pinCheck.status })

    const confirmedAt = new Date().toISOString()
    const { data: upd, error: updErr } = await sb
      .from('leave_promotion_notices')
      .update({ confirmed_at: confirmedAt, confirmed_ip: meta.ip, confirmed_user_agent: meta.userAgent })
      .eq('id', notice.id)
      .is('confirmed_at', null)
      .select('confirmed_at')
    if (updErr) throw new Error(updErr.message)
    if (!upd || upd.length === 0) {
      // 동시에 다른 요청이 먼저 확인한 경우
      const { data: again } = await sb.from('leave_promotion_notices').select('confirmed_at, reply_deadline').eq('id', notice.id).maybeSingle()
      return NextResponse.json({ ok: true, already: true, confirmed_at: fmtKSTDateTime(again?.confirmed_at), reply_deadline: again?.reply_deadline ?? null })
    }

    // 2차 통보는 회신 기한 없이 도달만 기록
    const recv = notice.stage === 2
      ? await markReceivedOnlyIfEmpty(sb, notice.id, confirmedAt, 'pin_confirm')
      : await markReceivedIfEmpty(sb, notice.id, confirmedAt, 'pin_confirm')
    if (recv.error) throw new Error(recv.error)

    const { data: after } = await sb.from('leave_promotion_notices').select('reply_deadline').eq('id', notice.id).maybeSingle()
    return NextResponse.json({
      ok: true,
      already: false,
      confirmed_at: fmtKSTDateTime(confirmedAt),
      reply_deadline: after?.reply_deadline ?? null,
    })
  } catch (e) {
    console.error('[leave-notice confirm] 오류:', e)
    return NextResponse.json({ ok: false, error: '처리 중 오류가 발생했습니다.' }, { status: 500 })
  }
}
