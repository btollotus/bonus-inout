// app/api/cron/leave-promotion-stage1/route.ts
// 연차 사용촉진 1차 촉구 자동 발송 (Vercel Cron, vercel.json: "0 0 1-10 7 *" = 7/1~7/10 매일 KST 09:00)
//
// - CRON_SECRET 검증은 app/api/cron/auto-stock-out/route.ts 와 같은 방식 (Authorization: Bearer)
// - LEAVE_PROMO_AUTO_SEND 가 'on' 이 아니면 아무것도 하지 않음 (기본 꺼짐)
// - 오늘(KST)이 {올해}-07-01 ~ 07-10 이 아니면 아무것도 하지 않음
// - 대상: 재직 · leave_exempt=false · email 있음 · 입사 1년 이상 · 올해 잔여 > 0 · 올해 legal 1차가 아직 sent 아님
//   입사 1년 미만(월 단위 연차) 직원은 발송하지 않고 "별도 일정 대상"으로 결과에 표시
// - 발송은 수동 1차 발송과 같은 공용 함수(lib/leave/stage1Send.ts) 사용, sent_by='auto-cron'
// - 한 명 실패해도 계속. 이미 sent 인 직원은 건너뜀(같은 날 두 번 실행돼도 중복 발송 없음)
// - 끝나면 관리자(bonusmate@naver.com)에게 결과 요약 메일 1통

import { NextRequest, NextResponse } from 'next/server'
import { todayKST } from '@/lib/utils/date'
import { isEmployed } from '@/lib/leave/calcRemaining'
import {
  type EmployeeForPromo, loadLeaveStatus, sendResendEmail, serviceClient, siteUrl,
} from '@/lib/leave/promoServer'
import { legalStage1Errors, loadPrevLegalStage1, rootNoticeId, sendStage1Notice } from '@/lib/leave/stage1Send'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const SENT_BY = 'auto-cron'
const SUMMARY_TO = 'bonusmate@naver.com'
const PENDING_GUARD_MIN = 10 // 다른 실행이 방금 만든 pending 행이 있으면 동시 실행으로 보고 건너뜀
const SEND_GAP_MS = 600 // Resend 초당 요청 제한 대비 발송 간격

type Item = { name: string; reason: string }

// 입사 1년 미만: 오늘(KST) < 입사일의 1년 뒤 같은 날짜 (YYYY-MM-DD 문자열 비교)
function underOneYear(hireDate: string | null, today: string): boolean {
  if (!hireDate || !/^\d{4}-\d{2}-\d{2}/.test(hireDate)) return false
  const ymd = hireDate.slice(0, 10)
  const anniv = `${Number(ymd.slice(0, 4)) + 1}${ymd.slice(4)}`
  return today < anniv
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  if (process.env.LEAVE_PROMO_AUTO_SEND !== 'on') {
    return NextResponse.json({ skipped: 'disabled' })
  }

  const today = todayKST()
  const year = Number(today.slice(0, 4))
  if (today < `${year}-07-01` || today > `${year}-07-10`) {
    return NextResponse.json({ skipped: 'out_of_window', today })
  }

  const base = siteUrl()
  if (!base) return NextResponse.json({ error: 'NEXT_PUBLIC_SITE_URL 환경변수가 올바르지 않습니다.' }, { status: 500 })

  const sb = serviceClient()
  const sent: Item[] = []
  const failed: Item[] = []
  const skipped: Item[] = []
  const separate: Item[] = [] // 입사 1년 미만 — 별도 일정 대상
  let resignedCount = 0

  try {
    const { data: emps, error: empErr } = await sb
      .from('employees')
      .select('id, name, email, hire_date, resign_date, leave_exempt, leave_career_start_year, auth_user_id')
      .order('name', { ascending: true })
    if (empErr) throw new Error('employees 조회 실패: ' + empErr.message)

    let sentCount = 0
    for (const emp of (emps || []) as EmployeeForPromo[]) {
      try {
        if (!isEmployed(emp.resign_date, today)) { resignedCount++; continue }
        if (emp.leave_exempt) { skipped.push({ name: emp.name, reason: '연차 적용 제외(leave_exempt)' }); continue }
        if (!emp.email?.trim()) { skipped.push({ name: emp.name, reason: '직원 이메일 없음' }); continue }
        if (underOneYear(emp.hire_date, today)) {
          separate.push({ name: emp.name, reason: `입사 1년 미만(입사일 ${emp.hire_date}) — 월 단위 연차, 별도 일정 대상` })
          continue
        }

        const prev = await loadPrevLegalStage1(sb, emp.id, year)
        if (prev.some((n) => n.send_status === 'sent' || n.received_at)) {
          skipped.push({ name: emp.name, reason: '올해 법정 1차 이미 발송됨' })
          continue
        }
        const guardFrom = Date.now() - PENDING_GUARD_MIN * 60 * 1000
        if (prev.some((n) => n.send_status === 'pending' && new Date(n.created_at).getTime() > guardFrom)) {
          skipped.push({ name: emp.name, reason: `발송 진행 중(${PENDING_GUARD_MIN}분 이내 pending 기록 있음)` })
          continue
        }

        const status = await loadLeaveStatus(sb, emp, year)
        // 수동 발송과 같은 법정 조건으로 최종 확인 (기간·재직·제외·이메일·잔여)
        const errors = legalStage1Errors(emp, status, year, today)
        if (errors.length) { skipped.push({ name: emp.name, reason: errors.join(' / ') }); continue }

        if (sentCount > 0) await new Promise((r) => setTimeout(r, SEND_GAP_MS))
        sentCount++
        const r = await sendStage1Notice(sb, {
          emp, status, leaveYear: year, mode: 'legal', to: emp.email!.trim(), sentBy: SENT_BY,
          parentNoticeId: rootNoticeId(prev), today, base, logTag: 'cron/leave-promotion-stage1',
        })
        if (r.ok) sent.push({ name: emp.name, reason: `잔여 ${status.remaining}일 → ${emp.email!.trim()}` })
        else failed.push({ name: emp.name, reason: `메일 발송 실패: ${r.error}` })
      } catch (e) {
        failed.push({ name: emp.name, reason: e instanceof Error ? e.message : '처리 오류' })
      }
    }
  } catch (e) {
    console.error('[cron/leave-promotion-stage1] 오류:', e)
    failed.push({ name: '(전체)', reason: e instanceof Error ? e.message : '서버 오류' })
  }

  // 관리자 결과 요약 메일
  const section = (title: string, items: Item[]) =>
    [`■ ${title} (${items.length}명)`, ...(items.length ? items.map((i) => `- ${i.name}: ${i.reason}`) : ['- 없음']), '']
  const lines = [
    `${year}년 연차 사용촉진 1차 자동 발송 결과 (실행일 ${today} KST)`,
    '',
    ...section('발송 성공', sent),
    ...section('발송 실패', failed),
    ...section('건너뜀', skipped),
    ...section('별도 일정 대상 (입사 1년 미만)', separate),
    `퇴사자 ${resignedCount}명은 대상에서 제외했습니다.`,
    '실패·누락 직원은 7/10까지 매일 09:00(KST)에 자동 재시도합니다. 이미 발송된 직원은 다시 보내지 않습니다.',
  ]
  const text = lines.join('\n')
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"></head><body style="font-family:'Malgun Gothic','맑은 고딕',sans-serif;font-size:14px;line-height:1.7;color:#222;">${lines.map((l) => (l === '' ? '<br>' : `<div>${escapeHtml(l)}</div>`)).join('')}</body></html>`
  const subject = `[연차촉진 자동발송] ${today} 성공 ${sent.length} · 실패 ${failed.length} · 건너뜀 ${skipped.length} · 별도 ${separate.length}`
  const summary = await sendResendEmail({ to: SUMMARY_TO, subject, text, html })
  if (!summary.ok) console.error('[cron/leave-promotion-stage1] 요약 메일 실패:', summary.error)

  return NextResponse.json({
    today, year,
    sent, failed, skipped, separate, resigned: resignedCount,
    summary_mail: summary.ok ? 'sent' : `failed: ${summary.error}`,
  })
}
