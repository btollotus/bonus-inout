'use client'

// app/leave-notice/[token]/LeaveNoticeClient.tsx
// 직원용 연차 사용촉진 통보 확인 화면 — 로그인 없음.
// - 링크를 여는 것만으로는 확인 처리하지 않는다. [통보 내용 수령 확인] + 본인 PIN 으로만 확인.
// - 사용계획 제출은 수령 확인 후, PIN 재확인과 함께.

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  PLAN_UNIT_LABEL, sumPlanDays, validatePlan, type PlanItem, type PlanUnit,
} from '@/lib/leave/planValidation'
import { isWeekendYMD } from '@/lib/leave/replyDeadline'

type NoticeView = {
  mode: 'legal' | 'test'
  stage: number
  leave_year: number
  employee_name: string
  email_subject: string
  email_body: string
  sent_at: string | null
  received: boolean
  received_at: string | null
  received_via: 'pin_confirm' | 'paper' | null
  confirmed_at: string | null
  reply_deadline: string | null
  current_remaining: number
}

type LatestPlan = {
  plan: PlanItem[]
  plan_days: number
  submitted_via: 'link' | 'admin_entry' | null
  submitted_at: string | null
} | null

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']
const UNIT_ORDER: (PlanUnit | null)[] = [null, 'FULL', 'AM', 'PM']

function ymd(y: number, m: number, d: number) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function fmtDays(n: number) {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)))
}

export default function LeaveNoticeClient({ token }: { token: string }) {
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState<NoticeView | null>(null)
  const [latestPlan, setLatestPlan] = useState<LatestPlan>(null)
  const [designated, setDesignated] = useState<{ plan: PlanItem[]; designated_days: number } | null>(null) // 2차 통보
  const [today, setToday] = useState('')
  const [holidays, setHolidays] = useState<Set<string>>(new Set())

  // 수령 확인
  const [confirmPin, setConfirmPin] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [confirmMsg, setConfirmMsg] = useState('')

  // 사용계획
  const [plan, setPlan] = useState<Record<string, PlanUnit>>({})
  const [calYM, setCalYM] = useState<{ y: number; m: number } | null>(null)
  const [replyNote, setReplyNote] = useState('')
  const [replyPin, setReplyPin] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [replyMsg, setReplyMsg] = useState('')
  const [replyErrors, setReplyErrors] = useState<string[]>([])

  const load = useCallback(async () => {
    setLoading(true); setLoadError('')
    try {
      const res = await fetch(`/api/leave-notice/${encodeURIComponent(token)}`, { cache: 'no-store' })
      if (res.status === 404) { setNotFound(true); return }
      const json = await res.json()
      if (!json.ok) { setLoadError(json.error || '조회 실패'); return }
      setNotice(json.notice)
      setLatestPlan(json.latest_plan)
      setDesignated(json.designated ? { plan: Array.isArray(json.designated.plan) ? json.designated.plan : [], designated_days: Number(json.designated.designated_days) || 0 } : null)
      setToday(json.today)
      setHolidays(new Set<string>(Array.isArray(json.holidays) ? json.holidays : []))
      setCalYM((prev) => prev ?? { y: Number(json.today.slice(0, 4)), m: Number(json.today.slice(5, 7)) })
    } catch {
      setLoadError('네트워크 오류로 조회하지 못했습니다.')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => { load() }, [load])

  const planItems: PlanItem[] = useMemo(
    () => Object.entries(plan).map(([date, unit]) => ({ date, unit })).sort((a, b) => a.date.localeCompare(b.date)),
    [plan],
  )
  const planTotal = sumPlanDays(planItems)

  async function handleConfirm() {
    if (!confirmPin) { setConfirmMsg('PIN을 입력해 주세요.'); return }
    setConfirming(true); setConfirmMsg('')
    try {
      const res = await fetch(`/api/leave-notice/${encodeURIComponent(token)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: confirmPin }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) { setConfirmMsg(json.error || '확인 처리에 실패했습니다.'); return }
      setConfirmPin('')
      setConfirmMsg(json.already ? `이미 ${json.confirmed_at}에 수령 확인되었습니다.` : '수령 확인되었습니다.')
      await load()
    } catch {
      setConfirmMsg('네트워크 오류가 발생했습니다.')
    } finally {
      setConfirming(false)
    }
  }

  function toggleDate(date: string) {
    setPlan((prev) => {
      const cur = prev[date] ?? null
      const next = UNIT_ORDER[(UNIT_ORDER.indexOf(cur) + 1) % UNIT_ORDER.length]
      const copy = { ...prev }
      if (next) copy[date] = next
      else delete copy[date]
      return copy
    })
  }

  async function handleSubmitPlan() {
    if (!notice) return
    // 화면에서 먼저 형식 검증 (기존 휴가 중복은 서버에서 확인)
    const errs = validatePlan(planItems, {
      today, leaveYear: notice.leave_year, remainingDays: notice.current_remaining, existingDates: new Set(),
      isHoliday: (d) => holidays.has(d),
    })
    if (errs.length) { setReplyErrors(errs); return }
    if (!replyPin) { setReplyErrors(['PIN을 입력해 주세요.']); return }
    setSubmitting(true); setReplyErrors([]); setReplyMsg('')
    try {
      const res = await fetch(`/api/leave-notice/${encodeURIComponent(token)}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: replyPin, plan: planItems, note: replyNote }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) {
        setReplyErrors(json.errors?.length ? json.errors : [json.error || '제출에 실패했습니다.'])
        return
      }
      setReplyPin(''); setPlan({}); setReplyNote('')
      setReplyMsg(`사용계획(${fmtDays(json.plan_days)}일)이 제출되었습니다.`)
      await load()
    } catch {
      setReplyErrors(['네트워크 오류가 발생했습니다.'])
    } finally {
      setSubmitting(false)
    }
  }

  if (loading && !notice) {
    return <div className="min-h-screen flex items-center justify-center text-sm text-gray-500">불러오는 중…</div>
  }
  if (notFound) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <div className="text-center">
          <div className="text-4xl mb-2">404</div>
          <div className="text-sm text-gray-600">통보를 찾을 수 없습니다. 링크 주소를 다시 확인해 주세요.</div>
        </div>
      </div>
    )
  }
  if (loadError || !notice) {
    return <div className="min-h-screen flex items-center justify-center text-sm text-red-600 p-6">{loadError || '조회 실패'}</div>
  }

  const yearEnd = `${notice.leave_year}-12-31`
  const deadlinePassed = !!notice.reply_deadline && today > notice.reply_deadline
  const canPlan = notice.stage === 1 && !!notice.confirmed_at

  // 달력
  const cal = calYM ?? { y: Number(today.slice(0, 4)), m: Number(today.slice(5, 7)) }
  const firstDow = new Date(Date.UTC(cal.y, cal.m - 1, 1)).getUTCDay()
  const daysInMonth = new Date(Date.UTC(cal.y, cal.m, 0)).getUTCDate()
  const minYM = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7))
  const maxYM = notice.leave_year * 12 + 12
  const curYM = cal.y * 12 + cal.m
  function moveMonth(delta: number) {
    const v = curYM + delta
    if (v < minYM || v > maxYM) return
    const y = Math.floor((v - 1) / 12)
    const m = v - y * 12
    setCalYM({ y, m })
  }

  return (
    <div className="min-h-screen bg-gray-50 py-6 px-4">
      <div className="max-w-2xl mx-auto space-y-4">
        {notice.mode === 'test' && (
          <div className="rounded-xl border-2 border-amber-400 bg-amber-50 px-4 py-3 text-sm font-bold text-amber-800">
            🧪 테스트 통보입니다. 실제 법정 통보가 아닙니다.
          </div>
        )}

        {/* 현황 */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-1 text-sm">
          <div className="text-base font-bold text-gray-900">{notice.employee_name}님 · {notice.leave_year}년 연차 사용촉진 통보</div>
          <div className="text-gray-700">
            도달: {notice.received
              ? <>확인됨 ({notice.received_at}, {notice.received_via === 'paper' ? '종이 교부' : '수령 확인'})</>
              : <span className="text-gray-500">아직 수령 확인 전</span>}
          </div>
          {notice.stage === 1 && (
          <div className="text-gray-700">
            회신 기한: {notice.reply_deadline
              ? <span className={deadlinePassed ? 'text-red-600 font-semibold' : 'font-semibold'}>{notice.reply_deadline}{deadlinePassed ? ' (지남)' : ''}</span>
              : <span className="text-gray-500">수령 확인 후 계산됩니다</span>}
          </div>
          )}
          <div className="text-gray-700">현재 잔여 연차: <span className="font-semibold">{fmtDays(notice.current_remaining)}일</span></div>
        </div>

        {/* 통보 원문 */}
        <div className="bg-white rounded-xl border border-gray-200">
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
            <div className="text-sm font-semibold text-gray-900">{notice.email_subject}</div>
            <button type="button" onClick={() => window.print()}
              className="print:hidden text-xs px-3 py-1.5 rounded-lg border border-gray-300 hover:bg-gray-50">🖨️ 인쇄</button>
          </div>
          <pre className="px-4 py-4 text-sm text-gray-800 whitespace-pre-wrap break-all font-sans leading-relaxed">{notice.email_body}</pre>
        </div>

        {/* 수령 확인 */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3 print:hidden">
          <div className="text-sm font-bold text-gray-900">통보 내용 수령 확인</div>
          {notice.confirmed_at ? (
            <div className="text-sm text-green-700">✅ {notice.confirmed_at}에 수령 확인되었습니다.</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password" inputMode="numeric" autoComplete="off" maxLength={8}
                  value={confirmPin} onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, ''))}
                  placeholder="본인 PIN"
                  className="w-32 border border-gray-300 rounded-lg px-3 py-2 text-sm"
                />
                <button type="button" onClick={handleConfirm} disabled={confirming}
                  className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold disabled:opacity-50">
                  {confirming ? '확인 중…' : '통보 내용 수령 확인'}
                </button>
              </div>
              <p className="text-xs text-gray-500">수령 확인은 통보를 받았다는 사실만 확인하며, 사용계획 제출이나 권리 포기를 의미하지 않습니다.</p>
            </>
          )}
          {confirmMsg && <div className="text-sm text-gray-700">{confirmMsg}</div>}
        </div>

        {/* 2차: 회사 지정 연차 사용일 */}
        {notice.stage === 2 && designated && (
          <div className="bg-white rounded-xl border border-gray-200 p-4 text-sm space-y-2">
            <div className="font-bold text-gray-900">회사 지정 연차 사용일 ({fmtDays(designated.designated_days)}일)</div>
            <ul className="list-disc pl-5 text-gray-800">
              {[...designated.plan].sort((a, b) => a.date.localeCompare(b.date)).map((p) => (
                <li key={p.date}>{p.date} ({WEEKDAYS[new Date(p.date + 'T00:00:00Z').getUTCDay()]}) · {PLAN_UNIT_LABEL[p.unit] ?? p.unit}</li>
              ))}
            </ul>
            <p className="text-xs text-gray-500">지정된 휴가일에 변경이 필요한 사정이 있는 경우에는 사전에 회사 담당자와 협의해 주시기 바랍니다.</p>
          </div>
        )}

        {/* 제출한 계획 */}
        {latestPlan && (
          <div className="bg-white rounded-xl border border-gray-200 p-4 text-sm space-y-2">
            <div className="font-bold text-gray-900">제출한 사용계획 ({fmtDays(latestPlan.plan_days)}일)</div>
            <div className="text-xs text-gray-500">
              제출: {latestPlan.submitted_at} · {latestPlan.submitted_via === 'admin_entry' ? '회사 대리 등록' : '본인 제출'}
            </div>
            <ul className="list-disc pl-5 text-gray-800">
              {latestPlan.plan.map((p) => (
                <li key={p.date}>{p.date} ({WEEKDAYS[new Date(p.date + 'T00:00:00Z').getUTCDay()]}) · {PLAN_UNIT_LABEL[p.unit]}</li>
              ))}
            </ul>
          </div>
        )}

        {/* 사용계획 제출 */}
        {notice.stage === 1 && (
          <div className={`bg-white rounded-xl border border-gray-200 p-4 space-y-3 print:hidden ${canPlan ? '' : 'opacity-50'}`}>
            <div className="text-sm font-bold text-gray-900">연차 사용계획 제출</div>
            {!canPlan ? (
              <div className="text-xs text-gray-500">수령 확인 후 제출할 수 있습니다.</div>
            ) : (
              <>
                {deadlinePassed && <div className="text-xs text-red-600">회신 기한({notice.reply_deadline})이 지났습니다. 제출은 가능하며 제출 시각이 기록됩니다.</div>}
                <div className="text-xs text-gray-500">
                  날짜를 누를 때마다 종일 → 오전 반차 → 오후 반차 → 선택 해제 순으로 바뀝니다. 잔여일 일부만 제출해도 됩니다. (오늘·지난 날짜, 토·일, 공휴일, {yearEnd} 이후 선택 불가)
                </div>

                <div className="flex items-center justify-between">
                  <button type="button" onClick={() => moveMonth(-1)} disabled={curYM <= minYM}
                    className="px-2 py-1 text-sm rounded border border-gray-200 disabled:opacity-30">◀</button>
                  <div className="text-sm font-semibold">{cal.y}년 {cal.m}월</div>
                  <button type="button" onClick={() => moveMonth(1)} disabled={curYM >= maxYM}
                    className="px-2 py-1 text-sm rounded border border-gray-200 disabled:opacity-30">▶</button>
                </div>
                <div className="grid grid-cols-7 gap-1 text-center text-xs">
                  {WEEKDAYS.map((w, i) => (
                    <div key={w} className={`py-1 font-semibold ${i === 0 ? 'text-red-500' : i === 6 ? 'text-blue-500' : 'text-gray-500'}`}>{w}</div>
                  ))}
                  {Array.from({ length: firstDow }).map((_, i) => <div key={`b${i}`} />)}
                  {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((d) => {
                    const date = ymd(cal.y, cal.m, d)
                    const isHol = holidays.has(date)
                    const disabled = date <= today || date > yearEnd || isWeekendYMD(date) || isHol
                    const unit = plan[date]
                    return (
                      <button key={date} type="button" disabled={disabled} onClick={() => toggleDate(date)}
                        title={isHol ? '공휴일' : undefined}
                        className={`rounded-md py-2 border text-xs ${isHol
                          ? 'text-red-400 border-transparent bg-red-50'
                          : disabled
                          ? 'text-gray-300 border-transparent'
                          : unit === 'FULL' ? 'bg-indigo-600 text-white border-indigo-600'
                          : unit === 'AM' ? 'bg-sky-200 text-sky-900 border-sky-300'
                          : unit === 'PM' ? 'bg-cyan-200 text-cyan-900 border-cyan-300'
                          : 'border-gray-200 hover:bg-gray-50'}`}>
                        <div>{d}</div>
                        <div className="text-[10px] leading-none h-3">{isHol ? '공휴일' : unit === 'FULL' ? '종일' : unit === 'AM' ? '오전' : unit === 'PM' ? '오후' : ''}</div>
                      </button>
                    )
                  })}
                </div>

                {planItems.length > 0 && (
                  <ul className="text-sm text-gray-800 space-y-1">
                    {planItems.map((p) => (
                      <li key={p.date} className="flex items-center gap-2">
                        <span>{p.date} ({WEEKDAYS[new Date(p.date + 'T00:00:00Z').getUTCDay()]})</span>
                        <select value={p.unit} onChange={(e) => setPlan((prev) => ({ ...prev, [p.date]: e.target.value as PlanUnit }))}
                          className="border border-gray-300 rounded px-1 py-0.5 text-xs">
                          <option value="FULL">종일</option>
                          <option value="AM">오전 반차</option>
                          <option value="PM">오후 반차</option>
                        </select>
                        <button type="button" onClick={() => setPlan((prev) => { const c = { ...prev }; delete c[p.date]; return c })}
                          className="text-xs text-red-500">삭제</button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className={`text-sm font-semibold ${planTotal > notice.current_remaining ? 'text-red-600' : 'text-gray-900'}`}>
                  합계 {fmtDays(planTotal)}일 / 잔여 {fmtDays(notice.current_remaining)}일
                </div>

                <textarea value={replyNote} onChange={(e) => setReplyNote(e.target.value)} maxLength={500} rows={2}
                  placeholder="메모 (선택)" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="password" inputMode="numeric" autoComplete="off" maxLength={8}
                    value={replyPin} onChange={(e) => setReplyPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="본인 PIN 재확인"
                    className="w-36 border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                  <button type="button" onClick={handleSubmitPlan} disabled={submitting || planItems.length === 0}
                    className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold disabled:opacity-50">
                    {submitting ? '제출 중…' : '연차 사용계획 제출'}
                  </button>
                </div>
                {replyErrors.length > 0 && (
                  <ul className="text-xs text-red-600 list-disc pl-5">{replyErrors.map((e, i) => <li key={i}>{e}</li>)}</ul>
                )}
                {replyMsg && <div className="text-sm text-green-700">{replyMsg}</div>}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
