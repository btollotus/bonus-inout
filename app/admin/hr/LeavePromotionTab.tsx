'use client'

// app/admin/hr/LeavePromotionTab.tsx
// 연차 사용촉진(근로기준법 제61조) — 관리자 탭
// 조회: 브라우저 클라이언트(SELECT, ADMIN RLS). 쓰기: 모두 서버 API(/api/leave-promotion/*) 경유.
// 표는 mode='legal' 만 집계하고, 테스트 기록은 아래 접힘 목록에 따로 표시한다.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/browser'
import { todayKST, utcToKSTDate } from '@/lib/utils/date'
import {
  calcCompanyLeaveDays,
  computeRemaining,
  computeUsedMap,
  isEmployed,
} from '@/lib/leave/calcRemaining'
import {
  addDaysYMD,
  buildStage1Email,
  buildStage2Email,
  type PromotionEmail,
} from '@/lib/leave/promotionTemplate'
import { sumPlanDays, validatePlan, type PlanItem, type PlanUnit } from '@/lib/leave/planValidation'

type EmployeeRow = {
  id: string
  name: string
  email: string | null
  hire_date: string | null
  resign_date: string | null
  leave_exempt: boolean
  leave_career_start_year: number | null
  auth_user_id: string | null
}

type NoticeRow = {
  id: string
  employee_id: string
  stage: number
  mode: 'legal' | 'test'
  sent_at: string | null
  send_status: string
  send_error: string | null
  confirmed_at: string | null
  received_at: string | null
  received_via: 'pin_confirm' | 'paper' | null
  reply_deadline: string | null
  paper_delivered_at: string | null
  parent_notice_id: string | null
  email_to: string
  email_subject: string
  email_body: string
  created_at: string | null
}

type ReplyRow = {
  id: string
  notice_id: string
  employee_id: string
  plan_days: number
  submitted_at: string | null
  submitted_via: 'link' | 'admin_entry' | null
}

type TargetRow = {
  emp: EmployeeRow
  granted: number
  used: number
  remaining: number
  notices: NoticeRow[]          // legal 1차, 최신순
  latest: NoticeRow | null
  received: NoticeRow | null    // 도달된 통보(가장 이른 도달)
  stage1Sent: string | null
  stage1Confirmed: string | null
  planDays: number | null
  stage2Sent: string | null
  stage2Confirmed: string | null
}

type Phase = { label: string; className: string }

function legalPhase(today: string, year: number): Phase {
  if (today < `${year}-07-01`) return { label: '기간 전 (1차 촉구 기간 시작 전)', className: 'bg-gray-100 text-gray-700' }
  if (today <= `${year}-07-10`) return { label: '1차 촉구 기간', className: 'bg-blue-100 text-blue-800' }
  if (today <= `${year}-10-31`) return { label: '2차 지정 통보 기간', className: 'bg-amber-100 text-amber-800' }
  return { label: '기한 지남 (2차 지정 통보 기한 경과)', className: 'bg-red-100 text-red-700' }
}

function fmtDays(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)))
}

function nowKSTLocalInput(): string {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16).replace(' ', 'T')
}

function kstDateTime(iso: string | null): string {
  if (!iso) return '-'
  return new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16)
}

function reachLabel(n: NoticeRow | null): string {
  if (!n?.received_at) return '미도달'
  return n.received_via === 'paper' ? '종이' : '확인'
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function openPrintWindow(n: NoticeRow) {
  const w = window.open('', '_blank')
  if (!w) return
  w.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>${escapeHtml(n.email_subject)}</title>
<style>body{font-family:'Malgun Gothic','맑은 고딕',sans-serif;padding:32px;line-height:1.7;font-size:14px}pre{white-space:pre-wrap;font-family:inherit}
.sign{margin-top:48px}</style></head><body>
<h3>${escapeHtml(n.email_subject)}</h3><pre>${escapeHtml(n.email_body)}</pre>
<div class="sign">위 통보서를 수령하였습니다.<br><br>수령일: ________________ &nbsp;&nbsp; 성명: ________________ (서명)</div>
</body></html>`)
  w.document.close()
  w.focus()
  w.print()
}

type SendModal = { kind: 'legal'; row: TargetRow } | { kind: 'test'; employeeId: string }
type PaperModal = { notice: NoticeRow; employeeName: string }
type ReplyModal = { notice: NoticeRow; employeeName: string; remaining: number }

export default function LeavePromotionTab() {
  const supabase = useMemo(() => createClient(), [])
  const today = todayKST()
  const thisYear = Number(today.slice(0, 4))

  const [year, setYear] = useState<number>(thisYear)
  const [employees, setEmployees] = useState<EmployeeRow[]>([])
  const [rows, setRows] = useState<TargetRow[]>([])
  const [testNotices, setTestNotices] = useState<NoticeRow[]>([])
  const [repliesByNotice, setRepliesByNotice] = useState<Record<string, ReplyRow>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [noticeError, setNoticeError] = useState('')
  const [adminEmail, setAdminEmail] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null)
  const [showTests, setShowTests] = useState(false)

  const [preview, setPreview] = useState<(PromotionEmail & { title: string }) | null>(null)
  const [sendModal, setSendModal] = useState<SendModal | null>(null)
  const [paperModal, setPaperModal] = useState<PaperModal | null>(null)
  const [replyModal, setReplyModal] = useState<ReplyModal | null>(null)

  const years = [thisYear + 1, thisYear, thisYear - 1]
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => setAdminEmail(data?.user?.email ?? ''))
  }, [supabase])

  useEffect(() => {
    let active = true
    async function load() {
      setLoading(true); setError(''); setNoticeError('')

      const { data: empData, error: empErr } = await supabase
        .from('employees')
        .select('id, name, email, hire_date, resign_date, leave_exempt, leave_career_start_year, auth_user_id')
        .order('name')
      if (empErr) { if (active) { setError(empErr.message); setLoading(false) } return }
      const emps = (empData || []) as EmployeeRow[]

      const { data: balData, error: balErr } = await supabase
        .from('leave_balance')
        .select('employee_id, total_granted')
        .eq('year', year)
      if (balErr) { if (active) { setError(balErr.message); setLoading(false) } return }
      const grantedMap: Record<string, number> = {}
      for (const b of (balData || [])) if (b.employee_id) grantedMap[b.employee_id] = Number(b.total_granted)

      const { data: reqData, error: reqErr } = await supabase
        .from('leave_requests')
        .select('employee_id, user_id, leave_type')
        .gte('leave_date', `${year}-01-01`)
        .lte('leave_date', `${year}-12-31`)
      if (reqErr) { if (active) { setError(reqErr.message); setLoading(false) } return }
      const usedMap = computeUsedMap(reqData || [], emps)

      // 촉진 통보 기록 (테이블 미생성 등 오류 시 표는 그대로, 기록 칸만 "-")
      const { data: noticeData, error: nErr } = await supabase
        .from('leave_promotion_notices')
        .select('id, employee_id, stage, mode, sent_at, send_status, send_error, confirmed_at, received_at, received_via, reply_deadline, paper_delivered_at, parent_notice_id, email_to, email_subject, email_body, created_at')
        .eq('leave_year', year)
        .order('created_at', { ascending: false })
      const notices = (nErr ? [] : (noticeData || [])) as NoticeRow[]

      let replyMap: Record<string, ReplyRow> = {}
      let rErrMsg = ''
      if (notices.length > 0) {
        const { data: repData, error: rErr } = await supabase
          .from('leave_promotion_replies')
          .select('id, notice_id, employee_id, plan_days, submitted_at, submitted_via')
          .in('notice_id', notices.map((n) => n.id))
          .order('submitted_at', { ascending: false })
        if (rErr) rErrMsg = rErr.message
        // 통보별 가장 최근 제출
        replyMap = {}
        for (const r of (repData || []) as ReplyRow[]) if (!replyMap[r.notice_id]) replyMap[r.notice_id] = { ...r, plan_days: Number(r.plan_days) }
      }

      const legal = notices.filter((n) => n.mode === 'legal')
      const list: TargetRow[] = emps
        .filter((e) => isEmployed(e.resign_date, today) && !e.leave_exempt)
        .map((e) => {
          const granted = grantedMap[e.id] ?? calcCompanyLeaveDays(e.hire_date, year, e.leave_career_start_year)
          const used = usedMap[e.id] ?? 0
          const s1 = legal.filter((n) => n.employee_id === e.id && n.stage === 1)
          const s2 = legal.filter((n) => n.employee_id === e.id && n.stage === 2)
          const receivedList = s1.filter((n) => n.received_at).sort((a, b) => a.received_at!.localeCompare(b.received_at!))
          const sentS1 = s1.find((n) => n.send_status === 'sent' && n.sent_at)
          const confirmedS1 = s1.find((n) => n.confirmed_at)
          const sentS2 = s2.find((n) => n.send_status === 'sent' && n.sent_at)
          const confirmedS2 = s2.find((n) => n.confirmed_at)
          // 이 직원의 1차 통보들에 대한 가장 최근 계획
          const plans = s1.map((n) => replyMap[n.id]).filter(Boolean) as ReplyRow[]
          plans.sort((a, b) => (b.submitted_at ?? '').localeCompare(a.submitted_at ?? ''))
          return {
            emp: e,
            granted,
            used,
            remaining: computeRemaining(granted, used),
            notices: s1,
            latest: s1[0] ?? null,
            received: receivedList[0] ?? null,
            stage1Sent: sentS1?.sent_at ? utcToKSTDate(sentS1.sent_at) : null,
            stage1Confirmed: confirmedS1?.confirmed_at ? utcToKSTDate(confirmedS1.confirmed_at) : null,
            planDays: plans[0] ? plans[0].plan_days : null,
            stage2Sent: sentS2?.sent_at ? utcToKSTDate(sentS2.sent_at) : null,
            stage2Confirmed: confirmedS2?.confirmed_at ? utcToKSTDate(confirmedS2.confirmed_at) : null,
          }
        })

      if (!active) return
      if (nErr) setNoticeError(nErr.message)
      else if (rErrMsg) setNoticeError(`사용계획 조회 실패: ${rErrMsg}`)
      setEmployees(emps)
      setRows(list)
      setTestNotices(notices.filter((n) => n.mode === 'test'))
      setRepliesByNotice(replyMap)
      setLoading(false)
    }
    load()
    return () => { active = false }
  }, [supabase, year, today, reloadKey])

  const phase = legalPhase(today, year)
  const inLegalWindow = today >= `${year}-07-01` && today <= `${year}-07-10`
  const exampleDate = addDaysYMD(today, 7)
  const empName = (id: string) => employees.find((e) => e.id === id)?.name ?? '(알 수 없음)'

  function legalBlockReason(r: TargetRow): string | null {
    if (!inLegalWindow) return `법정 기간(${year}-07-01~07-10) 아님`
    if (!(r.remaining > 0)) return '잔여 0일'
    if (!r.emp.email?.trim()) return '이메일 없음'
    return null
  }

  function stage1Preview(e: EmployeeRow, r: { granted: number; used: number; remaining: number }) {
    return buildStage1Email({
      name: e.name, year, baseDate: today, grantedDays: r.granted, usedDays: r.used, remainingDays: r.remaining,
    })
  }

  function openStage1Preview(r: TargetRow) {
    setPreview({ ...stage1Preview(r.emp, r), title: `1차 촉구 미리보기 — ${r.emp.name}` })
  }

  function openStage2Preview(r: TargetRow) {
    const mail = buildStage2Email({ name: r.emp.name, year, designatedDates: [exampleDate] })
    setPreview({ ...mail, title: `2차 지정 통보 미리보기 (예시 날짜, 4단계에서 재작성 예정) — ${r.emp.name}` })
  }

  const legalCount = rows.filter((r) => r.latest).length

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-[1400px] mx-auto space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-bold text-gray-900">📨 연차 사용촉진 (근로기준법 제61조)</h2>
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm bg-white"
          >
            {years.map((y) => <option key={y} value={y}>{y}년</option>)}
          </select>
          <button type="button" onClick={reload} className="text-xs px-2 py-1 rounded-md border border-gray-300 bg-white hover:bg-gray-50">새로고침</button>
          <span className="text-xs text-gray-500">자동 발송 없음 — 모든 발송은 버튼 클릭으로만</span>
        </div>

        {/* 법정 시기 안내 */}
        <div className="bg-white border border-gray-200 rounded-xl p-4 flex flex-wrap items-center gap-3">
          <div className="text-sm text-gray-800">
            <span className="font-semibold">법정 시기</span>
            {' '}· 1차 촉구 {year}-07-01 ~ {year}-07-10 / 2차 지정 통보 {year}-10-31까지
          </div>
          <span className={`text-xs font-semibold px-2 py-1 rounded-md ${phase.className}`}>
            오늘 {today} 기준: {phase.label}
          </span>
        </div>

        {flash && (
          <div className={`text-sm rounded-lg p-3 ${flash.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-700'}`}>
            {flash.text}
            <button type="button" onClick={() => setFlash(null)} className="ml-3 text-xs underline">닫기</button>
          </div>
        )}
        {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg p-3">조회 오류: {error}</div>}
        {noticeError && (
          <div className="bg-amber-50 text-amber-800 text-xs rounded-lg p-3">
            촉진 통보 기록 조회 실패(테이블 미생성 가능) — 발송·도달 칸은 &quot;-&quot;로 표시합니다. ({noticeError})
          </div>
        )}

        <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-600 text-xs">
              <tr>
                <th className="px-2 py-2 text-left">이름</th>
                <th className="px-2 py-2 text-right">부여</th>
                <th className="px-2 py-2 text-right">사용</th>
                <th className="px-2 py-2 text-right">잔여</th>
                <th className="px-2 py-2 text-center">이메일</th>
                <th className="px-2 py-2 text-center">1차 발송</th>
                <th className="px-2 py-2 text-center">1차 확인</th>
                <th className="px-2 py-2 text-center">도달</th>
                <th className="px-2 py-2 text-center">도달일</th>
                <th className="px-2 py-2 text-center">회신 기한</th>
                <th className="px-2 py-2 text-right">제출 계획</th>
                <th className="px-2 py-2 text-right">미지정</th>
                <th className="px-2 py-2 text-center">2차 발송</th>
                <th className="px-2 py-2 text-center">2차 확인</th>
                <th className="px-2 py-2 text-left">작업</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={15} className="px-3 py-6 text-center text-gray-400">불러오는 중…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={15} className="px-3 py-6 text-center text-gray-400">대상 직원이 없습니다.</td></tr>
              ) : rows.map((r) => {
                const block = legalBlockReason(r)
                const unassigned = r.planDays === null ? null : Math.max(0, r.remaining - r.planDays)
                const failed = r.latest?.send_status === 'failed'
                return (
                  <tr key={r.emp.id} className="border-t border-gray-100 align-top">
                    <td className="px-2 py-2 font-medium text-gray-900 whitespace-nowrap">{r.emp.name}</td>
                    <td className="px-2 py-2 text-right">{fmtDays(r.granted)}</td>
                    <td className="px-2 py-2 text-right">{fmtDays(r.used)}</td>
                    <td className={`px-2 py-2 text-right font-semibold ${r.remaining > 0 ? 'text-indigo-700' : 'text-gray-400'}`}>{fmtDays(r.remaining)}</td>
                    <td className="px-2 py-2 text-center">{r.emp.email?.trim() ? '있음' : <span className="text-red-600">없음</span>}</td>
                    <td className="px-2 py-2 text-center text-gray-600 whitespace-nowrap">
                      {r.stage1Sent ?? '-'}
                      {r.notices.length > 1 && <div className="text-[10px] text-gray-400">총 {r.notices.length}건</div>}
                      {failed && <div className="text-[10px] text-red-600" title={r.latest?.send_error ?? ''}>최근 발송 실패</div>}
                    </td>
                    <td className="px-2 py-2 text-center text-gray-600">{r.stage1Confirmed ?? '-'}</td>
                    <td className={`px-2 py-2 text-center ${r.received ? 'text-green-700 font-semibold' : r.latest ? 'text-amber-700' : 'text-gray-400'}`}>
                      {r.latest ? reachLabel(r.received) : '-'}
                    </td>
                    <td className="px-2 py-2 text-center text-gray-600">{r.received?.received_at ? utcToKSTDate(r.received.received_at) : '-'}</td>
                    <td className="px-2 py-2 text-center text-gray-600">{r.received?.reply_deadline ?? '-'}</td>
                    <td className="px-2 py-2 text-right">{r.planDays === null ? '-' : fmtDays(r.planDays)}</td>
                    <td className="px-2 py-2 text-right">{unassigned === null ? (r.received ? fmtDays(r.remaining) : '-') : fmtDays(unassigned)}</td>
                    <td className="px-2 py-2 text-center text-gray-600">{r.stage2Sent ?? '-'}</td>
                    <td className="px-2 py-2 text-center text-gray-600">{r.stage2Confirmed ?? '-'}</td>
                    <td className="px-2 py-2">
                      <div className="flex flex-wrap gap-1">
                        {!r.received && (
                          <button type="button" disabled={!!block}
                            onClick={() => setSendModal({ kind: 'legal', row: r })}
                            title={block ?? ''}
                            className="text-xs px-2 py-1 rounded-md bg-indigo-600 text-white disabled:bg-gray-200 disabled:text-gray-500">
                            {r.latest ? '재발송' : '1차 발송'}
                          </button>
                        )}
                        {!r.received && r.latest && !r.latest.paper_delivered_at && (
                          <button type="button" onClick={() => setPaperModal({ notice: r.latest!, employeeName: r.emp.name })}
                            className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">종이 교부 등록</button>
                        )}
                        {r.received && (
                          <button type="button" onClick={() => setReplyModal({ notice: r.received!, employeeName: r.emp.name, remaining: r.remaining })}
                            className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">대리 등록</button>
                        )}
                        <button type="button" onClick={() => setSendModal({ kind: 'test', employeeId: r.emp.id })}
                          className="text-xs px-2 py-1 rounded-md border border-amber-300 text-amber-800 hover:bg-amber-50">테스트 발송</button>
                        <button type="button" onClick={() => openStage1Preview(r)}
                          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">1차 미리보기</button>
                        <button type="button" onClick={() => openStage2Preview(r)}
                          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 미리보기</button>
                      </div>
                      {!r.received && block && <div className="text-[10px] text-gray-500 mt-1">발송 불가: {block}</div>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-500">
          대상: 재직(퇴사일 없음 또는 오늘 이후) · 연차 적용 대상(leave_exempt 아님). 부여는 해당 연도 leave_balance.total_granted(없으면 회사 규칙 계산),
          사용은 해당 연도 휴가 신청 기록 합산(연차·금요휴무 1일, 반차 0.5일). 표는 법정(legal) 통보만 집계합니다. 법정 1차 통보 {legalCount}명.
          미지정 = 잔여 − 제출 계획.
        </p>

        {/* 테스트 기록 */}
        <div className="bg-white border border-gray-200 rounded-xl">
          <button type="button" onClick={() => setShowTests((v) => !v)}
            className="w-full text-left px-4 py-3 text-sm font-semibold text-gray-800 flex items-center justify-between">
            <span>🧪 테스트 발송 기록 ({testNotices.length}건) — 법정 집계에서 제외</span>
            <span className="text-xs text-gray-500">{showTests ? '접기 ▲' : '펼치기 ▼'}</span>
          </button>
          {showTests && (
            <div className="border-t border-gray-100 overflow-x-auto">
              <div className="px-4 pt-3">
                <button type="button" onClick={() => setSendModal({ kind: 'test', employeeId: '' })}
                  className="text-xs px-2 py-1 rounded-md border border-amber-300 text-amber-800 hover:bg-amber-50">+ 직원 선택해 테스트 발송</button>
              </div>
              <table className="w-full text-xs mt-2">
                <thead className="bg-gray-50 text-gray-600">
                  <tr>
                    <th className="px-2 py-2 text-left">직원</th>
                    <th className="px-2 py-2 text-left">받는 메일</th>
                    <th className="px-2 py-2 text-center">상태</th>
                    <th className="px-2 py-2 text-center">발송</th>
                    <th className="px-2 py-2 text-center">확인</th>
                    <th className="px-2 py-2 text-center">도달</th>
                    <th className="px-2 py-2 text-center">회신 기한</th>
                    <th className="px-2 py-2 text-right">계획</th>
                    <th className="px-2 py-2 text-left">작업</th>
                  </tr>
                </thead>
                <tbody>
                  {testNotices.length === 0 ? (
                    <tr><td colSpan={9} className="px-3 py-4 text-center text-gray-400">테스트 기록이 없습니다.</td></tr>
                  ) : testNotices.map((n) => {
                    const rep = repliesByNotice[n.id]
                    const emp = employees.find((e) => e.id === n.employee_id)
                    const st = emp ? rows.find((r) => r.emp.id === emp.id) : undefined
                    return (
                      <tr key={n.id} className="border-t border-gray-100">
                        <td className="px-2 py-2">{empName(n.employee_id)}</td>
                        <td className="px-2 py-2">{n.email_to}</td>
                        <td className={`px-2 py-2 text-center ${n.send_status === 'failed' ? 'text-red-600' : ''}`} title={n.send_error ?? ''}>{n.send_status}</td>
                        <td className="px-2 py-2 text-center">{kstDateTime(n.sent_at)}</td>
                        <td className="px-2 py-2 text-center">{kstDateTime(n.confirmed_at)}</td>
                        <td className="px-2 py-2 text-center">{n.received_at ? `${reachLabel(n)} ${kstDateTime(n.received_at)}` : '미도달'}</td>
                        <td className="px-2 py-2 text-center">{n.reply_deadline ?? '-'}</td>
                        <td className="px-2 py-2 text-right">{rep ? fmtDays(rep.plan_days) : '-'}</td>
                        <td className="px-2 py-2">
                          <div className="flex flex-wrap gap-1">
                            {!n.paper_delivered_at && !n.received_at && (
                              <button type="button" onClick={() => setPaperModal({ notice: n, employeeName: empName(n.employee_id) })}
                                className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">종이 교부 등록</button>
                            )}
                            {n.received_at && (
                              <button type="button"
                                onClick={() => setReplyModal({ notice: n, employeeName: empName(n.employee_id), remaining: st?.remaining ?? Number.POSITIVE_INFINITY })}
                                className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">대리 등록</button>
                            )}
                            <button type="button" onClick={() => openPrintWindow(n)}
                              className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">본문 인쇄</button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <p className="px-4 py-3 text-[11px] text-gray-500">
                테스트 기록은 삭제 권한이 없어 남아 있습니다(증빙 테이블 DELETE 금지). mode=&apos;test&apos; 로 구분되어 법정 집계·발송 판단에 쓰이지 않습니다.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* 미리보기 모달 */}
      {preview && (
        <Modal title={preview.title} onClose={() => setPreview(null)}
          subtitle="미리보기 전용 — 발송되지 않습니다. 실제 발송 본문에는 확인 링크와 담당자·연락처(환경변수)가 들어갑니다.">
          <MailView mail={preview} />
        </Modal>
      )}

      {sendModal && (
        <SendDialog
          modal={sendModal}
          year={year}
          today={today}
          employees={employees.filter((e) => isEmployed(e.resign_date, today))}
          rows={rows}
          defaultTestEmail={adminEmail}
          buildPreview={stage1Preview}
          onClose={() => setSendModal(null)}
          onDone={(ok, text) => { setFlash({ ok, text }); setSendModal(null); reload() }}
        />
      )}

      {paperModal && (
        <PaperDialog
          modal={paperModal}
          onClose={() => setPaperModal(null)}
          onDone={(ok, text) => { setFlash({ ok, text }); setPaperModal(null); reload() }}
        />
      )}

      {replyModal && (
        <ReplyDialog
          modal={replyModal}
          year={year}
          today={today}
          onClose={() => setReplyModal(null)}
          onDone={(ok, text) => { setFlash({ ok, text }); setReplyModal(null); reload() }}
        />
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────
// 공용 모달
// ─────────────────────────────────────────────────────
function Modal({ title, subtitle, onClose, children, footer }: {
  title: string; subtitle?: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode
}) {
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-6 py-4 border-b border-gray-100">
          <h3 className="text-base font-bold text-gray-900">{title}</h3>
          {subtitle && <p className="text-xs text-gray-500 mt-0.5">{subtitle}</p>}
        </div>
        <div className="px-6 py-4 overflow-y-auto space-y-3">{children}</div>
        <div className="px-6 py-3 border-t border-gray-100 flex justify-end gap-2">
          {footer}
          <button type="button" onClick={onClose}
            className="text-sm px-4 py-1.5 rounded-lg border border-gray-300 hover:bg-gray-50">닫기</button>
        </div>
      </div>
    </div>
  )
}

function MailView({ mail }: { mail: PromotionEmail }) {
  return (
    <>
      <div>
        <div className="text-xs text-gray-500 mb-1">제목</div>
        <div className="text-sm font-semibold text-gray-900">{mail.subject}</div>
      </div>
      <div>
        <div className="text-xs text-gray-500 mb-1">본문</div>
        <pre className="text-sm text-gray-800 whitespace-pre-wrap font-sans bg-gray-50 rounded-lg p-4 border border-gray-100">{mail.body}</pre>
      </div>
    </>
  )
}

// ─────────────────────────────────────────────────────
// 발송 (법정 / 테스트)
// ─────────────────────────────────────────────────────
function SendDialog({ modal, year, today, employees, rows, defaultTestEmail, buildPreview, onClose, onDone }: {
  modal: SendModal
  year: number
  today: string
  employees: EmployeeRow[]
  rows: TargetRow[]
  defaultTestEmail: string
  buildPreview: (e: EmployeeRow, r: { granted: number; used: number; remaining: number }) => PromotionEmail
  onClose: () => void
  onDone: (ok: boolean, text: string) => void
}) {
  const isTest = modal.kind === 'test'
  const [employeeId, setEmployeeId] = useState(modal.kind === 'legal' ? modal.row.emp.id : modal.employeeId)
  const [testEmail, setTestEmail] = useState(defaultTestEmail)
  const [agree, setAgree] = useState(false)
  const [sending, setSending] = useState(false)
  const [err, setErr] = useState('')

  const emp = employees.find((e) => e.id === employeeId) ?? null
  const row = rows.find((r) => r.emp.id === employeeId)
  // 테스트에서 표에 없는 직원(leave_exempt 등)은 잔여 정보 없이 미리보기 (실제 값은 서버에서 계산)
  const stats = row ? { granted: row.granted, used: row.used, remaining: row.remaining } : { granted: 0, used: 0, remaining: 0 }
  const mail = emp ? buildPreview(emp, stats) : null
  const isResend = modal.kind === 'legal' && !!modal.row.latest

  async function send() {
    if (!emp) { setErr('직원을 선택해 주세요.'); return }
    if (isTest && !testEmail.trim()) { setErr('받을 이메일을 입력해 주세요.'); return }
    if (!isTest && !agree) { setErr('발송 확인에 체크해 주세요.'); return }
    setSending(true); setErr('')
    try {
      const res = await fetch('/api/leave-promotion/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ employee_id: emp.id, leave_year: year, mode: isTest ? 'test' : 'legal', test_email: isTest ? testEmail.trim() : undefined }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) {
        // 발송 실패도 기록은 남으므로 목록을 새로 고친다
        onDone(false, `${emp.name}: ${json.error || '발송 실패'}`)
        return
      }
      onDone(true, `${emp.name}: ${isTest ? `테스트 메일을 ${json.to} 로 발송했습니다.` : `${json.resend ? '재발송' : '1차 촉구'} 메일을 발송했습니다.`}`)
    } catch {
      setErr('네트워크 오류가 발생했습니다.')
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal
      title={isTest ? '🧪 테스트 발송' : `${isResend ? '재발송' : '1차 촉구 발송'} — ${emp?.name ?? ''}`}
      subtitle={isTest
        ? '테스트 메일은 입력한 이메일로만 발송되며 직원에게는 발송되지 않습니다. 제목 앞에 [테스트]가 붙고 법정 집계에서 제외됩니다.'
        : `법정 통보로 ${emp?.email ?? ''} 에 발송합니다. 아래는 미리보기이며, 실제 본문에는 확인 링크와 담당자 정보가 들어갑니다.`}
      onClose={onClose}
      footer={
        <button type="button" onClick={send} disabled={sending || !emp}
          className={`text-sm px-4 py-1.5 rounded-lg text-white disabled:opacity-50 ${isTest ? 'bg-amber-600 hover:bg-amber-700' : 'bg-indigo-600 hover:bg-indigo-700'}`}>
          {sending ? '발송 중…' : isTest ? '테스트 발송' : '발송'}
        </button>
      }
    >
      {isTest && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="text-xs text-gray-600">직원 (PIN 확인은 이 직원의 PIN으로 합니다)
            <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}
              className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm">
              <option value="">선택</option>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.name}{e.leave_exempt ? ' (연차 제외)' : ''}</option>)}
            </select>
          </label>
          <label className="text-xs text-gray-600">받을 이메일
            <input type="email" value={testEmail} onChange={(e) => setTestEmail(e.target.value)}
              className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
          </label>
        </div>
      )}
      {mail && <MailView mail={{ ...mail, subject: isTest ? `[테스트] ${mail.subject}` : mail.subject }} />}
      {!isTest && (
        <label className="flex items-start gap-2 text-sm text-gray-800">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-1" />
          <span>{year}년 법정 1차 촉구 통보로 발송합니다. (오늘 {today}, 발송 기록은 삭제할 수 없습니다)</span>
        </label>
      )}
      {err && <div className="text-sm text-red-600">{err}</div>}
    </Modal>
  )
}

// ─────────────────────────────────────────────────────
// 종이 교부 등록
// ─────────────────────────────────────────────────────
function PaperDialog({ modal, onClose, onDone }: {
  modal: PaperModal; onClose: () => void; onDone: (ok: boolean, text: string) => void
}) {
  const [deliveredAt, setDeliveredAt] = useState(nowKSTLocalInput())
  const [deliveredBy, setDeliveredBy] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')

  async function save() {
    if (!deliveredBy.trim()) { setErr('교부자 이름을 입력해 주세요.'); return }
    setSaving(true); setErr('')
    try {
      const res = await fetch('/api/leave-promotion/paper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notice_id: modal.notice.id, delivered_at: deliveredAt, delivered_by: deliveredBy.trim(), note }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) { setErr(json.error || '등록 실패'); return }
      onDone(true, `${modal.employeeName}: 종이 교부를 등록했습니다.${json.reply_deadline ? ` 회신 기한 ${json.reply_deadline}` : ''}`)
    } catch {
      setErr('네트워크 오류가 발생했습니다.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={`종이 교부 등록 — ${modal.employeeName}`}
      subtitle="통보서를 직원에게 직접 건넨 일시를 등록합니다. 아직 도달 기록이 없으면 이 일시가 도달 시각이 되고 회신 기한이 계산됩니다. 한 번 등록하면 수정할 수 없습니다."
      onClose={onClose}
      footer={
        <button type="button" onClick={save} disabled={saving}
          className="text-sm px-4 py-1.5 rounded-lg bg-indigo-600 text-white disabled:opacity-50">{saving ? '저장 중…' : '등록'}</button>
      }
    >
      <div>
        <button type="button" onClick={() => openPrintWindow(modal.notice)}
          className="text-xs px-3 py-1.5 rounded-lg border border-gray-300 hover:bg-gray-50">🖨️ 통보서 인쇄 (수령 서명란 포함)</button>
      </div>
      <label className="block text-xs text-gray-600">교부 일시 (KST)
        <input type="datetime-local" value={deliveredAt} onChange={(e) => setDeliveredAt(e.target.value)}
          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">교부자
        <input type="text" value={deliveredBy} maxLength={50} onChange={(e) => setDeliveredBy(e.target.value)}
          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">메모 (선택)
        <textarea value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)}
          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
      </label>
      {err && <div className="text-sm text-red-600">{err}</div>}
    </Modal>
  )
}

// ─────────────────────────────────────────────────────
// 사용계획 대리 등록
// ─────────────────────────────────────────────────────
function ReplyDialog({ modal, year, today, onClose, onDone }: {
  modal: ReplyModal; year: number; today: string; onClose: () => void; onDone: (ok: boolean, text: string) => void
}) {
  const [items, setItems] = useState<PlanItem[]>([{ date: '', unit: 'FULL' }])
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [errs, setErrs] = useState<string[]>([])

  const filled = items.filter((i) => i.date)
  const total = sumPlanDays(filled)

  async function save() {
    // 공휴일·기존 휴가 중복은 서버(admin-reply)에서 검증 — 화면에는 공휴일 목록이 없어 여기서는 통과시킴
    const v = validatePlan(filled, { today, leaveYear: year, remainingDays: modal.remaining, existingDates: new Set(), isHoliday: () => false })
    if (v.length) { setErrs(v); return }
    setSaving(true); setErrs([])
    try {
      const res = await fetch('/api/leave-promotion/admin-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notice_id: modal.notice.id, plan: filled, note }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) { setErrs(json.errors?.length ? json.errors : [json.error || '등록 실패']); return }
      onDone(true, `${modal.employeeName}: 사용계획 ${fmtDays(json.plan_days)}일을 대리 등록했습니다.`)
    } catch {
      setErrs(['네트워크 오류가 발생했습니다.'])
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={`사용계획 대리 등록 — ${modal.employeeName}`}
      subtitle="직원이 종이·구두로 제출한 사용계획을 입력합니다. 기존 휴가 날짜와의 중복은 서버에서 확인합니다. 일부 일수만 등록해도 됩니다."
      onClose={onClose}
      footer={
        <button type="button" onClick={save} disabled={saving || filled.length === 0}
          className="text-sm px-4 py-1.5 rounded-lg bg-indigo-600 text-white disabled:opacity-50">{saving ? '저장 중…' : '등록'}</button>
      }
    >
      <div className="space-y-2">
        {items.map((it, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <input type="date" value={it.date} min={addDaysYMD(today, 1)} max={`${year}-12-31`}
              onChange={(e) => setItems((p) => p.map((x, i) => i === idx ? { ...x, date: e.target.value } : x))}
              className="border border-gray-300 rounded-lg px-2 py-1 text-sm" />
            <select value={it.unit}
              onChange={(e) => setItems((p) => p.map((x, i) => i === idx ? { ...x, unit: e.target.value as PlanUnit } : x))}
              className="border border-gray-300 rounded-lg px-2 py-1 text-sm">
              <option value="FULL">종일</option>
              <option value="AM">오전 반차</option>
              <option value="PM">오후 반차</option>
            </select>
            <button type="button" onClick={() => setItems((p) => p.filter((_, i) => i !== idx))}
              className="text-xs text-red-500">삭제</button>
          </div>
        ))}
        <button type="button" onClick={() => setItems((p) => [...p, { date: '', unit: 'FULL' }])}
          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">+ 날짜 추가</button>
      </div>
      <div className={`text-sm font-semibold ${total > modal.remaining ? 'text-red-600' : 'text-gray-900'}`}>
        합계 {fmtDays(total)}일 / 잔여 {Number.isFinite(modal.remaining) ? `${fmtDays(modal.remaining)}일` : '서버에서 확인'}
      </div>
      <label className="block text-xs text-gray-600">메모 (선택 — 제출 방식 등)
        <textarea value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)}
          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
      </label>
      {errs.length > 0 && <ul className="text-xs text-red-600 list-disc pl-5">{errs.map((e, i) => <li key={i}>{e}</li>)}</ul>}
    </Modal>
  )
}
