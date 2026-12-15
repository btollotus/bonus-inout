// app/api/leave-promotion/paper/route.ts
// 종이 통보서 직접 교부 등록 (ADMIN 전용)
//
// 입력: { notice_id, delivered_at: 'YYYY-MM-DDTHH:mm'(KST), delivered_by, note? }
// - 교부 기록(paper_*)은 한 번만 등록 (이미 있으면 409 — 증빙 덮어쓰기 금지)
// - received_at 이 비어 있으면 delivered_at 으로 도달 확정(received_via='paper'), 회신 기한 계산

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/require-admin'
import { UUID_RE, markReceivedIfEmpty, serviceClient } from '@/lib/leave/promoServer'
import { markReceivedOnlyIfEmpty } from '@/lib/leave/stage2Server'

const LOCAL_DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })

  const body = await req.json().catch(() => null)
  const noticeId = String(body?.notice_id ?? '')
  const deliveredLocal = String(body?.delivered_at ?? '')
  const deliveredBy = String(body?.delivered_by ?? '').trim()
  const note = String(body?.note ?? '').trim()

  if (!UUID_RE.test(noticeId) || !LOCAL_DT_RE.test(deliveredLocal)) {
    return NextResponse.json({ ok: false, error: '잘못된 요청입니다. (교부 일시 형식: YYYY-MM-DDTHH:mm)' }, { status: 400 })
  }
  if (!deliveredBy || deliveredBy.length > 50) {
    return NextResponse.json({ ok: false, error: '교부자 이름을 입력해 주세요. (50자 이내)' }, { status: 400 })
  }
  if (note.length > 500) {
    return NextResponse.json({ ok: false, error: '메모는 500자 이내로 입력해 주세요.' }, { status: 400 })
  }

  // KST 입력값 → timestamptz
  const delivered = new Date(`${deliveredLocal}:00+09:00`)
  if (Number.isNaN(delivered.getTime())) {
    return NextResponse.json({ ok: false, error: '교부 일시가 올바르지 않습니다.' }, { status: 400 })
  }
  if (delivered.getTime() > Date.now() + 5 * 60 * 1000) {
    return NextResponse.json({ ok: false, error: '교부 일시가 현재보다 미래입니다.' }, { status: 400 })
  }
  const deliveredISO = delivered.toISOString()

  const sb = serviceClient()
  try {
    const { data: notice, error } = await sb
      .from('leave_promotion_notices')
      .select('id, stage, paper_delivered_at, received_at, created_at')
      .eq('id', noticeId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!notice) return NextResponse.json({ ok: false, error: '통보 기록을 찾을 수 없습니다.' }, { status: 404 })
    if (notice.paper_delivered_at) {
      return NextResponse.json({ ok: false, error: '이미 종이 교부가 등록된 통보입니다.' }, { status: 409 })
    }
    if (notice.created_at && delivered.getTime() < new Date(notice.created_at).getTime() - 24 * 60 * 60 * 1000) {
      return NextResponse.json({ ok: false, error: '교부 일시가 통보 작성일보다 이전입니다.' }, { status: 400 })
    }

    const { data: upd, error: updErr } = await sb
      .from('leave_promotion_notices')
      .update({ paper_delivered_at: deliveredISO, paper_delivered_by: deliveredBy, paper_note: note || null })
      .eq('id', noticeId)
      .is('paper_delivered_at', null)
      .select('id')
    if (updErr) throw new Error(updErr.message)
    if (!upd || upd.length === 0) {
      return NextResponse.json({ ok: false, error: '이미 종이 교부가 등록된 통보입니다.' }, { status: 409 })
    }

    // 2차 통보는 회신 기한 없이 도달만 기록
    const recv = notice.stage === 2
      ? { ...(await markReceivedOnlyIfEmpty(sb, noticeId, deliveredISO, 'paper')), deadline: null, holidaySource: null }
      : await markReceivedIfEmpty(sb, noticeId, deliveredISO, 'paper')
    if (recv.error) throw new Error(recv.error)

    return NextResponse.json({
      ok: true,
      received_updated: recv.updated,
      reply_deadline: recv.updated ? recv.deadline : null,
      holiday_source: recv.holidaySource,
    })
  } catch (e) {
    console.error('[leave-promotion/paper] 오류:', e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : '서버 오류' }, { status: 500 })
  }
}
