// lib/leave/stage2Server.ts
// 연차 사용촉진 2차 — 서버 전용 조회·기록 함수 (service_role). route.ts 에서만 import.

import type { SupabaseClient } from '@supabase/supabase-js'
import { parsePlan, type PlanItem } from '@/lib/leave/planValidation'
import { chainRootId, earliestReceived, earliestSent, pickChain, type ChainNotice } from '@/lib/leave/stage2'

export const CHAIN_COLUMNS =
  'id, employee_id, leave_year, stage, mode, parent_notice_id, received_at, reply_deadline, send_status, sent_at, created_at, email_to'

export type ChainRow = ChainNotice & { employee_id: string; leave_year: number; email_to: string }

export type Stage1Context = {
  notice: ChainRow            // 요청으로 받은 1차 통보
  rootId: string
  chain: ChainRow[]           // 최초 통보 + 재발송
  received: ChainRow | null   // 체인에서 가장 먼저 도달한 행
  firstSent: ChainRow | null  // 체인에서 가장 먼저 발송 성공한 행
  latestPlan: PlanItem[] | null
  latestPlanSubmittedAt: string | null
  stage2: { id: string; parent_notice_id: string | null; send_status: string; mode: string; created_at: string | null }[]
}

export async function loadStage1Context(sb: SupabaseClient, stage1NoticeId: string): Promise<Stage1Context | null> {
  const { data: n, error } = await sb
    .from('leave_promotion_notices')
    .select(CHAIN_COLUMNS)
    .eq('id', stage1NoticeId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!n) return null
  const notice = n as unknown as ChainRow
  if (notice.stage !== 1) return null

  const rootId = chainRootId(notice)
  const { data: sameKind, error: e2 } = await sb
    .from('leave_promotion_notices')
    .select(CHAIN_COLUMNS)
    .eq('employee_id', notice.employee_id)
    .eq('leave_year', notice.leave_year)
    .eq('mode', notice.mode)
    .eq('stage', 1)
  if (e2) throw new Error(e2.message)
  const chain = pickChain((sameKind || []) as unknown as ChainRow[], rootId)
  const chainIds = chain.map((c) => c.id)

  // 체인의 최신 사용계획 (replies 는 추가만 — 가장 최근 제출이 현재 계획)
  let latestPlan: PlanItem[] | null = null
  let latestPlanSubmittedAt: string | null = null
  if (chainIds.length) {
    const { data: reps, error: e3 } = await sb
      .from('leave_promotion_replies')
      .select('plan, submitted_at')
      .in('notice_id', chainIds)
      .order('submitted_at', { ascending: false })
      .limit(1)
    if (e3) throw new Error(e3.message)
    if (reps && reps[0]) {
      latestPlan = parsePlan(reps[0].plan) ?? []
      latestPlanSubmittedAt = reps[0].submitted_at as string | null
    }
  }

  // 이 체인을 근거로 한 2차 통보들
  let stage2: Stage1Context['stage2'] = []
  if (chainIds.length) {
    const { data: s2, error: e4 } = await sb
      .from('leave_promotion_notices')
      .select('id, parent_notice_id, send_status, mode, created_at')
      .eq('stage', 2)
      .in('stage1_notice_id', chainIds)
      .order('created_at', { ascending: true })
    if (e4) throw new Error(e4.message)
    stage2 = (s2 || []) as Stage1Context['stage2']
  }

  return {
    notice,
    rootId,
    chain,
    received: earliestReceived(chain),
    firstSent: earliestSent(chain),
    latestPlan,
    latestPlanSubmittedAt,
    stage2,
  }
}

// 2차 통보 도달 기록 — 회신 기한은 계산하지 않는다 (received_at 이 비어 있을 때만)
export async function markReceivedOnlyIfEmpty(
  sb: SupabaseClient, noticeId: string, receivedAtISO: string, via: 'pin_confirm' | 'paper',
): Promise<{ updated: boolean; error?: string }> {
  const { data, error } = await sb
    .from('leave_promotion_notices')
    .update({ received_at: receivedAtISO, received_via: via })
    .eq('id', noticeId)
    .is('received_at', null)
    .select('id')
  if (error) return { updated: false, error: error.message }
  return { updated: (data?.length ?? 0) > 0 }
}
