// app/api/leave-promotion/holidays/route.ts
// 공휴일 날짜 목록 (ADMIN 전용) — 2차 사용일 지정 달력용
// GET ?from=YYYY-MM-DD&to=YYYY-MM-DD (최대 400일)
// 판정은 promoServer.loadHolidayChecker (사용계획 서버 검증과 같은 출처)

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/require-admin'
import { addDaysYMD } from '@/lib/leave/promotionTemplate'
import { loadHolidayChecker } from '@/lib/leave/promoServer'

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })

  const url = new URL(req.url)
  const from = url.searchParams.get('from') ?? ''
  const to = url.searchParams.get('to') ?? ''
  if (!YMD_RE.test(from) || !YMD_RE.test(to) || from > to) {
    return NextResponse.json({ ok: false, error: 'from/to 형식(YYYY-MM-DD)이 올바르지 않습니다.' }, { status: 400 })
  }
  const days = (Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86400000
  if (days > 400) return NextResponse.json({ ok: false, error: '조회 기간은 400일 이내여야 합니다.' }, { status: 400 })

  const checker = await loadHolidayChecker(from, to)
  const holidays: string[] = []
  for (let d = from; d <= to; d = addDaysYMD(d, 1)) if (checker.isHoliday(d)) holidays.push(d)
  return NextResponse.json({ ok: true, holidays, source: checker.source }, { headers: { 'Cache-Control': 'no-store' } })
}
