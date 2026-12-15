'use client'

// app/admin/hr/LeavePromotionTab.tsx
// 연차 사용촉진(근로기준법 제61조) — 2단계: 조회·미리보기 전용 (DB 쓰기·메일 발송 없음)

import { useEffect, useMemo, useState } from 'react'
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
  employee_id: string
  stage: number
  sent_at: string | null
  confirmed_at: string | null
  send_status: string
}

type TargetRow = {
  id: string
  name: string
  hasEmail: boolean
  granted: number
  used: number
  remaining: number
  stage1Sent: string | null
  stage1Confirmed: string | null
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

export default function LeavePromotionTab() {
  const supabase = useMemo(() => createClient(), [])
  const today = todayKST()
  const thisYear = Number(today.slice(0, 4))

  const [year, setYear] = useState<number>(thisYear)
  const [rows, setRows] = useState<TargetRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [noticeError, setNoticeError] = useState('')
  const [preview, setPreview] = useState<(PromotionEmail & { title: string }) | null>(null)

  const years = [thisYear + 1, thisYear, thisYear - 1]

  useEffect(() => {
    let active = true
    async function load() {
      setLoading(true); setError(''); setNoticeError('')

      const { data: empData, error: empErr } = await supabase
        .from('employees')
        .select('id, name, email, hire_date, resign_date, leave_exempt, leave_career_start_year, auth_user_id')
        .order('name')
      if (empErr) { if (active) { setError(empErr.message); setLoading(false) } return }
      const employees = (empData || []) as EmployeeRow[]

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
      const usedMap = computeUsedMap(reqData || [], employees)

      // 촉진 통보 기록 (테이블 미생성 등 오류 시 표는 그대로 표시하고 기록 칸만 "-")
      const { data: noticeData, error: nErr } = await supabase
        .from('leave_promotion_notices')
        .select('employee_id, stage, sent_at, confirmed_at, send_status')
        .eq('leave_year', year)
        .order('sent_at', { ascending: false })
      const notices = (nErr ? [] : (noticeData || [])) as NoticeRow[]

      // 직원·단계별 가장 최근 발송 성공 건
      const latest = (empId: string, stage: number) =>
        notices.find((n) => n.employee_id === empId && n.stage === stage && n.send_status === 'sent' && n.sent_at) ?? null

      const list: TargetRow[] = employees
        .filter((e) => isEmployed(e.resign_date, today) && !e.leave_exempt)
        .map((e) => {
          const granted = grantedMap[e.id] ?? calcCompanyLeaveDays(e.hire_date, year, e.leave_career_start_year)
          const used = usedMap[e.id] ?? 0
          const s1 = latest(e.id, 1)
          const s2 = latest(e.id, 2)
          return {
            id: e.id,
            name: e.name,
            hasEmail: !!e.email?.trim(),
            granted,
            used,
            remaining: computeRemaining(granted, used),
            stage1Sent: s1?.sent_at ? utcToKSTDate(s1.sent_at) : null,
            stage1Confirmed: s1?.confirmed_at ? utcToKSTDate(s1.confirmed_at) : null,
            stage2Sent: s2?.sent_at ? utcToKSTDate(s2.sent_at) : null,
            stage2Confirmed: s2?.confirmed_at ? utcToKSTDate(s2.confirmed_at) : null,
          }
        })

      if (!active) return
      if (nErr) setNoticeError(nErr.message)
      setRows(list)
      setLoading(false)
    }
    load()
    return () => { active = false }
  }, [supabase, year, today])

  const phase = legalPhase(today, year)
  const replyDeadline = addDaysYMD(today, 10)
  const exampleDate = addDaysYMD(today, 7)

  function openStage1(r: TargetRow) {
    const mail = buildStage1Email({ name: r.name, year, remainingDays: r.remaining, replyDeadline })
    setPreview({ ...mail, title: `1차 촉구 미리보기 — ${r.name}` })
  }

  function openStage2(r: TargetRow) {
    const mail = buildStage2Email({ name: r.name, year, designatedDates: [exampleDate] })
    setPreview({ ...mail, title: `2차 지정 통보 미리보기 (예시 날짜) — ${r.name}` })
  }

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-6xl mx-auto space-y-4">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-bold text-gray-900">📨 연차 사용촉진 (근로기준법 제61조)</h2>
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm bg-white"
          >
            {years.map((y) => <option key={y} value={y}>{y}년</option>)}
          </select>
          <span className="text-xs text-gray-500">조회·미리보기 전용 (발송 기능 없음)</span>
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

        {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg p-3">조회 오류: {error}</div>}
        {noticeError && (
          <div className="bg-amber-50 text-amber-800 text-xs rounded-lg p-3">
            촉진 통보 기록 조회 실패(테이블 미생성 가능) — 발송·확인 칸은 &quot;-&quot;로 표시합니다. ({noticeError})
          </div>
        )}

        <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-600 text-xs">
              <tr>
                <th className="px-3 py-2 text-left">이름</th>
                <th className="px-3 py-2 text-right">부여</th>
                <th className="px-3 py-2 text-right">사용</th>
                <th className="px-3 py-2 text-right">잔여</th>
                <th className="px-3 py-2 text-center">이메일</th>
                <th className="px-3 py-2 text-center">1차 발송</th>
                <th className="px-3 py-2 text-center">1차 확인</th>
                <th className="px-3 py-2 text-center">2차 발송</th>
                <th className="px-3 py-2 text-center">2차 확인</th>
                <th className="px-3 py-2 text-center">미리보기</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-400">불러오는 중…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-400">대상 직원이 없습니다.</td></tr>
              ) : rows.map((r) => (
                <tr key={r.id} className="border-t border-gray-100">
                  <td className="px-3 py-2 font-medium text-gray-900">{r.name}</td>
                  <td className="px-3 py-2 text-right">{fmtDays(r.granted)}</td>
                  <td className="px-3 py-2 text-right">{fmtDays(r.used)}</td>
                  <td className={`px-3 py-2 text-right font-semibold ${r.remaining > 0 ? 'text-indigo-700' : 'text-gray-400'}`}>{fmtDays(r.remaining)}</td>
                  <td className="px-3 py-2 text-center">{r.hasEmail ? '있음' : <span className="text-red-600">없음</span>}</td>
                  <td className="px-3 py-2 text-center text-gray-600">{r.stage1Sent ?? '-'}</td>
                  <td className="px-3 py-2 text-center text-gray-600">{r.stage1Confirmed ?? '-'}</td>
                  <td className="px-3 py-2 text-center text-gray-600">{r.stage2Sent ?? '-'}</td>
                  <td className="px-3 py-2 text-center text-gray-600">{r.stage2Confirmed ?? '-'}</td>
                  <td className="px-3 py-2 text-center whitespace-nowrap">
                    <button type="button" onClick={() => openStage1(r)}
                      className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50 mr-1">1차 미리보기</button>
                    <button type="button" onClick={() => openStage2(r)}
                      className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 미리보기</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-500">
          대상: 재직(퇴사일 없음 또는 오늘 이후) · 연차 적용 대상(leave_exempt 아님). 부여는 해당 연도 leave_balance.total_granted(없으면 회사 규칙 계산),
          사용은 해당 연도 휴가 신청 기록 합산(연차·금요휴무 1일, 반차 0.5일).
        </p>
      </div>

      {preview && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setPreview(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b border-gray-100">
              <h3 className="text-base font-bold text-gray-900">{preview.title}</h3>
              <p className="text-xs text-gray-500 mt-0.5">미리보기 전용 — 발송되지 않습니다. 확인 링크는 3단계에서 실제 주소로 채워집니다.</p>
            </div>
            <div className="px-6 py-4 overflow-y-auto space-y-3">
              <div>
                <div className="text-xs text-gray-500 mb-1">제목</div>
                <div className="text-sm font-semibold text-gray-900">{preview.subject}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">본문</div>
                <pre className="text-sm text-gray-800 whitespace-pre-wrap font-sans bg-gray-50 rounded-lg p-4 border border-gray-100">{preview.body}</pre>
              </div>
            </div>
            <div className="px-6 py-3 border-t border-gray-100 flex justify-end">
              <button type="button" onClick={() => setPreview(null)}
                className="text-sm px-4 py-1.5 rounded-lg bg-gray-800 text-white hover:bg-gray-700">닫기</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
