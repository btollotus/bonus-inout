// lib/leave/stage2.ts
// 연차 사용촉진 2차(근로기준법 제61조 제1항 제2호) — 1차 통보 체인·미지정 일수 계산 (순수 함수, 서버·화면 공용)
//
// 1차 통보 체인
// - 최초 통보(parent_notice_id = null)와 그 재발송(parent_notice_id = 최초 통보 id)들.
// - 도달·회신 기한은 체인에서 가장 먼저 도달(received_at)한 행 기준.
//
// 미지정 일수
// - 직원 지정 일수 = 체인의 최신 사용계획 항목 중
//     ① 날짜가 오늘(KST) "다음 날" 이후이고 (오늘·지난 날짜 제외)
//     ② 같은 날짜가 leave_requests 에 아직 없는 항목의 합 (FULL=1, AM/PM=0.5)
//   ※ ② 에 해당하는 항목은 이미 leave_requests 로 "사용"에 반영되어 잔여일에서 빠졌으므로 중복 차감하지 않는다.
// - 미지정 일수 = max(0, 현재 잔여일 − 직원 지정 일수)

import type { PlanItem } from '@/lib/leave/planValidation'

export type ChainNotice = {
  id: string
  stage: number
  mode: 'legal' | 'test'
  parent_notice_id: string | null
  received_at: string | null
  reply_deadline: string | null
  send_status: string
  sent_at: string | null
  created_at: string | null
}

export function chainRootId(n: { id: string; parent_notice_id: string | null }): string {
  return n.parent_notice_id ?? n.id
}

// 같은 직원·연도·mode 의 1차 통보 목록에서 rootId 체인만 골라낸다
export function pickChain<T extends ChainNotice>(stage1Notices: T[], rootId: string): T[] {
  return stage1Notices.filter((n) => n.stage === 1 && (n.id === rootId || n.parent_notice_id === rootId))
}

export function earliestReceived<T extends ChainNotice>(chain: T[]): T | null {
  const r = chain.filter((n) => n.received_at).sort((a, b) => a.received_at!.localeCompare(b.received_at!))
  return r[0] ?? null
}

export function earliestSent<T extends ChainNotice>(chain: T[]): T | null {
  const s = chain.filter((n) => n.send_status === 'sent' && n.sent_at).sort((a, b) => a.sent_at!.localeCompare(b.sent_at!))
  return s[0] ?? null
}

function unitDays(u: PlanItem['unit']): number {
  return u === 'FULL' ? 1 : 0.5
}

export type ExcludedPlanItem = { item: PlanItem; reason: 'today_or_past' | 'already_requested' }

export type UnassignedResult = {
  remaining: number
  employeeDesignated: number
  unassigned: number
  counted: PlanItem[]
  excluded: ExcludedPlanItem[]
}

export function computeUnassigned(p: {
  remaining: number                 // calcRemaining 기준 현재 잔여일
  latestPlan: PlanItem[] | null     // 체인의 최신 사용계획 (없으면 null)
  today: string                     // todayKST()
  existingDates: Set<string>        // 같은 직원의 leave_requests.leave_date
}): UnassignedResult {
  const counted: PlanItem[] = []
  const excluded: ExcludedPlanItem[] = []
  for (const item of p.latestPlan ?? []) {
    if (item.date <= p.today) excluded.push({ item, reason: 'today_or_past' })
    else if (p.existingDates.has(item.date)) excluded.push({ item, reason: 'already_requested' })
    else counted.push(item)
  }
  const employeeDesignated = counted.reduce((s, i) => s + unitDays(i.unit), 0)
  return {
    remaining: p.remaining,
    employeeDesignated,
    unassigned: Math.max(0, p.remaining - employeeDesignated),
    counted,
    excluded,
  }
}

// 2차 발송 가능 여부 — 서버(send-stage2)와 화면(버튼 활성)이 같은 규칙을 쓴다
export function stage2Blockers(p: {
  mode: 'legal' | 'test'
  today: string
  leaveYear: number
  received: { reply_deadline: string | null } | null
  chainHasSent: boolean           // 체인에 발송 성공(sent) 1차가 있는지
  stage2AlreadySent: boolean      // 체인에 같은 mode 의 2차가 이미 sent 인지
  employed: boolean
  leaveExempt: boolean
  hasEmail: boolean
  unassigned: number
}): string[] {
  const out: string[] = []
  if (!p.chainHasSent) out.push('1차 통보가 발송(sent)되지 않았습니다.')
  if (!p.received) out.push('1차 통보가 도달(수령 확인 또는 종이 교부)되지 않았습니다.')
  if (p.stage2AlreadySent) out.push('이미 2차 지정 통보가 발송되었습니다.')
  if (p.mode === 'legal') {
    if (p.received && (!p.received.reply_deadline || !(p.today > p.received.reply_deadline))) {
      out.push(`1차 회신 기한(${p.received.reply_deadline ?? '-'})이 지나지 않았습니다.`)
    }
    if (p.today > `${p.leaveYear}-10-31`) out.push(`2차 지정 통보 기한(${p.leaveYear}-10-31)이 지났습니다.`)
    if (!p.employed) out.push('재직 중인 직원이 아닙니다.')
    if (p.leaveExempt) out.push('연차 적용 제외(leave_exempt) 직원입니다.')
    if (!p.hasEmail) out.push('직원 이메일이 없습니다.')
  }
  if (!(p.unassigned > 0)) out.push('미지정 연차가 없습니다.')
  return out
}

// 회사 지정안 검증(공통) — validatePlan 결과에 더해 쓰는 2차 전용 규칙
export function validateStage2Extra(plan: PlanItem[], ctx: { employeePlanDates: Set<string>; unassigned: number }): string[] {
  const errors: string[] = []
  for (const p of plan) {
    if (ctx.employeePlanDates.has(p.date)) errors.push(`${p.date}: 직원이 사용계획으로 지정한 날짜입니다.`)
  }
  const total = plan.reduce((s, i) => s + unitDays(i.unit), 0)
  if (total !== ctx.unassigned) errors.push(`지정 합계 ${total}일이 미지정 일수 ${ctx.unassigned}일과 같아야 합니다.`)
  return errors
}
