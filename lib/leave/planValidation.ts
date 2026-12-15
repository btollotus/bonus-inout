// lib/leave/planValidation.ts
// 직원 연차 사용계획 검증 (순수 함수 — 서버 API와 화면 공용)
//
// 규칙
// - 날짜는 오늘(KST) 다음 날부터 {leaveYear}-12-31 이하 (오늘 불가)
// - 토·일, 공휴일 불가
// - 같은 직원의 기존 leave_requests 날짜와 중복 불가
// - 계획 안에서 같은 날짜 중복 불가
// - 합계(FULL=1, AM/PM=0.5)는 현재 잔여일 이하. 일부 일수만 제출해도 허용 (최소 1건)

import { isWeekendYMD } from '@/lib/leave/replyDeadline'

export type PlanUnit = 'FULL' | 'AM' | 'PM'
export type PlanItem = { date: string; unit: PlanUnit }

export const PLAN_UNIT_LABEL: Record<PlanUnit, string> = { FULL: '종일', AM: '오전 반차', PM: '오후 반차' }

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_ITEMS = 60

export function planUnitDays(unit: PlanUnit): number {
  return unit === 'FULL' ? 1 : 0.5
}

export function sumPlanDays(plan: PlanItem[]): number {
  return plan.reduce((s, p) => s + planUnitDays(p.unit), 0)
}

function isRealDate(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

// 입력값(JSON)을 PlanItem[] 으로 정규화. 형식이 틀리면 null.
export function parsePlan(input: unknown): PlanItem[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_ITEMS) return null
  const out: PlanItem[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return null
    const date = String((raw as any).date ?? '')
    const unit = String((raw as any).unit ?? '').toUpperCase()
    if (!isRealDate(date)) return null
    if (unit !== 'FULL' && unit !== 'AM' && unit !== 'PM') return null
    out.push({ date, unit })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

export function validatePlan(
  plan: PlanItem[],
  ctx: {
    today: string            // todayKST()
    leaveYear: number
    remainingDays: number    // 현재 잔여일 (서버에서 다시 계산한 값)
    existingDates: Set<string> // 같은 직원의 기존 leave_requests.leave_date
    isHoliday: (ymd: string) => boolean // 공휴일 판정 (서버: promoServer.loadHolidayChecker)
  },
): string[] {
  const errors: string[] = []
  const yearEnd = `${ctx.leaveYear}-12-31`
  const seen = new Set<string>()
  if (plan.length === 0) errors.push('사용 날짜를 1개 이상 선택해 주세요.')
  for (const p of plan) {
    if (p.date <= ctx.today) errors.push(`${p.date}: 오늘 이후 날짜만 선택할 수 있습니다.`)
    if (p.date > yearEnd) errors.push(`${p.date}: 사용 기한(${yearEnd})을 넘었습니다.`)
    if (isWeekendYMD(p.date)) errors.push(`${p.date}: 토·일은 선택할 수 없습니다.`)
    else if (ctx.isHoliday(p.date)) errors.push(`${p.date}: 공휴일은 선택할 수 없습니다.`)
    if (ctx.existingDates.has(p.date)) errors.push(`${p.date}: 이미 등록된 휴가가 있는 날짜입니다.`)
    if (seen.has(p.date)) errors.push(`${p.date}: 같은 날짜가 중복되었습니다.`)
    seen.add(p.date)
  }
  const total = sumPlanDays(plan)
  if (total > ctx.remainingDays) {
    errors.push(`계획 합계 ${total}일이 현재 잔여 ${ctx.remainingDays}일보다 많습니다.`)
  }
  return errors
}
