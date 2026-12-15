// app/api/leave-promotion/auto-send-status/route.ts
// 1차 자동 발송(cron) 켜짐 여부 조회 (ADMIN 전용, 읽기 전용) — 환경변수 LEAVE_PROMO_AUTO_SEND === 'on'

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/require-admin'

export const dynamic = 'force-dynamic'

export async function GET() {
  const auth = await requireAdmin()
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })
  return NextResponse.json({ ok: true, enabled: process.env.LEAVE_PROMO_AUTO_SEND === 'on' })
}
