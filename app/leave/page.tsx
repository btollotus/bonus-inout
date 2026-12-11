'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/browser'
import { todayKST } from '@/lib/utils/date'

import { useRef } from 'react'
import type { RealtimeChannel } from "@supabase/supabase-js";

type NewWoNotification = {
  id: string; client_name: string; product_name: string;
  work_order_no: string; order_date: string; created_at: string;
};

function playNotificationSound() {
  try {
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
    const notes = [
      { freq: 523.25, start: 0.0, dur: 0.15 },
      { freq: 659.25, start: 0.18, dur: 0.15 },
      { freq: 783.99, start: 0.36, dur: 0.25 },
    ];
    notes.forEach(({ freq, start, dur }) => {
      const osc = ctx.createOscillator(); const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination); osc.type = "sine";
      osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
      gain.gain.setValueAtTime(0, ctx.currentTime + start);
      gain.gain.linearRampToValueAtTime(0.4, ctx.currentTime + start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
      osc.start(ctx.currentTime + start); osc.stop(ctx.currentTime + start + dur + 0.05);
    });
  } catch (e) { console.warn("알림음 재생 실패:", e); }
}

// =====================================================================
// 타입 정의
// =====================================================================
type LeaveRequest = {
  id: string
  user_id: string
  employee_name: string
    leave_type: 'ANNUAL' | 'HALF_AM' | 'HALF_PM' | 'SICK' | 'FRIDAY_OFF' | 'SPECIAL' | 'REMOTE' | 'REMOTE_AM' | 'REMOTE_PM' | 'EDU' | 'EDU_AM' | 'EDU_PM'
  leave_date: string
  note: string | null
  created_at: string
}

type AllLeaveRequest = LeaveRequest & {
  is_mine: boolean
}

type LeaveBalance = {
  total_days: number
  used_days: number
  remaining_days: number
}

type EmpLeaveBalance = {
  employee_id: string
  employee_name: string
  total_days: number
  used_days: number
  remaining_days: number
  manual_override?: boolean
  override_reason?: string
  hire_date?: string
  career_start_year?: number | null
}

// 보건증: employee_health_certs 테이블 (id, employee_id, exam_date, note, created_at)
type HealthCert = {
  id: string
  employee_id: string
  employee_name: string
  exam_date: string
  renew_date: string // exam_date + 1년
}

// =====================================================================
// 상수
// =====================================================================
const LEAVE_TYPE_LABEL: Record<string, string> = {
  ANNUAL: '연차 (1일)',
  HALF_AM: '반차 - 오전 (0.5일)',
  HALF_PM: '반차 - 오후 (0.5일)',
  SICK: '병가 (1일)',
  FRIDAY_OFF: '금요일 휴무 (1일)',
  SPECIAL: '경조사 휴가 (유급)',
  REMOTE: '재택 (종일)',
  REMOTE_AM: '재택 - 오전',
  REMOTE_PM: '재택 - 오후',
  EDU: '교육 (종일)',
  EDU_AM: '교육 - 오전',
  EDU_PM: '교육 - 오후',
}
const LEAVE_TYPE_SHORT: Record<string, string> = {
  ANNUAL: '연차', HALF_AM: '오전반차', HALF_PM: '오후반차',
  SICK: '병가', FRIDAY_OFF: '금휴', SPECIAL: '경조사', REMOTE: '종일재택',
  REMOTE_AM: '오전재택', REMOTE_PM: '오후재택',
  EDU: '종일교육', EDU_AM: '오전교육', EDU_PM: '오후교육',
}
const LEAVE_TYPE_DAYS: Record<string, number> = {
  ANNUAL: 1, HALF_AM: 0.5, HALF_PM: 0.5, SICK: 1, FRIDAY_OFF: 1, SPECIAL: 0, REMOTE: 0,
  REMOTE_AM: 0, REMOTE_PM: 0, EDU: 0, EDU_AM: 0, EDU_PM: 0,
}
const MY_BG: Record<string, string> = {
  ANNUAL: 'bg-blue-500', HALF_AM: 'bg-indigo-500', HALF_PM: 'bg-violet-500',
  SICK: 'bg-rose-500', FRIDAY_OFF: 'bg-orange-500', SPECIAL: 'bg-yellow-500',
  REMOTE: 'bg-teal-500', REMOTE_AM: 'bg-teal-500', REMOTE_PM: 'bg-teal-500',
  EDU: 'bg-cyan-600', EDU_AM: 'bg-cyan-600', EDU_PM: 'bg-cyan-600',
}
const OTHER_STYLE: Record<string, string> = {
  ANNUAL: 'bg-blue-100 text-blue-800', HALF_AM: 'bg-indigo-100 text-indigo-800',
  HALF_PM: 'bg-violet-100 text-violet-800', SICK: 'bg-rose-100 text-rose-800',
  FRIDAY_OFF: 'bg-orange-100 text-orange-800', SPECIAL: 'bg-yellow-100 text-yellow-800',
  REMOTE: 'bg-teal-100 text-teal-800', REMOTE_AM: 'bg-teal-100 text-teal-800', REMOTE_PM: 'bg-teal-100 text-teal-800',
  EDU: 'bg-cyan-100 text-cyan-800', EDU_AM: 'bg-cyan-100 text-cyan-800', EDU_PM: 'bg-cyan-100 text-cyan-800',
}

// 휴가 유형 선택 UI — 같은 종류끼리 한 줄로 묶어 가로 배치 (신청/관리자 모달 공용)
const LEAVE_TYPE_GROUPS: { title: string; items: { key: string; text: string; sub?: string }[] }[] = [
  { title: '휴가', items: [
    { key: 'ANNUAL', text: '연차', sub: '1일' },
    { key: 'SICK', text: '병가', sub: '1일' },
    { key: 'FRIDAY_OFF', text: '금요휴무', sub: '1일' },
    { key: 'SPECIAL', text: '경조사', sub: '유급' },
  ] },
  { title: '반차', items: [
    { key: 'HALF_AM', text: '오전', sub: '0.5일' },
    { key: 'HALF_PM', text: '오후', sub: '0.5일' },
  ] },
  { title: '재택', items: [
    { key: 'REMOTE', text: '종일' },
    { key: 'REMOTE_AM', text: '오전' },
    { key: 'REMOTE_PM', text: '오후' },
  ] },
  { title: '교육', items: [
    { key: 'EDU', text: '종일' },
    { key: 'EDU_AM', text: '오전' },
    { key: 'EDU_PM', text: '오후' },
  ] },
]

function LeaveTypePicker({ name, value, onChange }: { name: string; value: string; onChange: (key: string) => void }) {
  return (
    <div className="space-y-1.5">
      {LEAVE_TYPE_GROUPS.map(g => (
        <div key={g.title} className="flex items-stretch gap-1.5">
          <span className="w-9 shrink-0 flex items-center text-xs font-semibold text-gray-500">{g.title}</span>
          <div className="flex-1 grid grid-cols-4 gap-1.5">
            {g.items.map(it => (
              <label key={it.key} title={LEAVE_TYPE_LABEL[it.key]}
                className={`flex flex-col items-center justify-center py-2 rounded-xl border cursor-pointer transition-colors text-center ${
                  value===it.key ? 'border-blue-500 bg-blue-50 text-blue-700 font-semibold' : 'border-gray-200 text-gray-700 hover:border-gray-300'}`}>
                <input type="radio" name={name} value={it.key} checked={value===it.key}
                  onChange={() => onChange(it.key)} className="sr-only" />
                <span className="text-xs leading-tight">{it.text}</span>
                {it.sub && <span className="text-[10px] leading-tight text-gray-400 mt-0.5">{it.sub}</span>}
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// =====================================================================
// 공휴일 (2024~2028) - 2026년 설날 정정
// =====================================================================
const GCAL_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_CALENDAR_API_KEY ?? "";
const KR_HOLIDAY_CAL = "ko.south_korea%23holiday%40group.v.calendar.google.com";

const KR_PUBLIC_HOLIDAYS = new Set([
  "새해첫날", "신정",
  "설날", "설날 연휴", "설날 전날",
  "삼일절", "어린이날", "부처님오신날",
  "현충일", "광복절", "제헌절",
  "추석", "추석 연휴", "추석 전날",
  "개천절", "한글날", "크리스마스",
  "대체 공휴일", "대체공휴일",
  "선거일", "지방선거", "대통령선거", "국회의원선거",
  "임시공휴일",
]);

const MANUAL_HOLIDAYS: Record<string, string> = {
  "2026-03-02": "대체공휴일(삼일절)",
  "2026-05-25": "대체공휴일(부처님오신날)",
  "2026-08-17": "대체공휴일(광복절)",
  "2026-10-05": "대체공휴일(개천절)",
  "2027-02-09": "대체공휴일(설날)",
};

function isPublicHoliday(summary: string): boolean {
  if (!summary) return false;
  if (summary === "크리스마스 이브") return false;
  for (const h of KR_PUBLIC_HOLIDAYS) {
    if (summary.includes(h)) return true;
  }
  return false;
}

async function fetchKoreaHolidays(year: number, month: number): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  map[`${year}-01-02`] = "창립기념일";
  try {
    const from = new Date(year, month - 1, 1).toISOString();
    const to = new Date(year, month, 1).toISOString();
    const url = `https://www.googleapis.com/calendar/v3/calendars/${KR_HOLIDAY_CAL}/events?key=${GCAL_API_KEY}&timeMin=${from}&timeMax=${to}&singleEvents=true&maxResults=50`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Google Calendar API error: ${res.status}`);
    const data = await res.json();
    for (const item of (data.items ?? [])) {
      const dateStr = item.start?.date as string | undefined;
      const summary = String(item.summary ?? "").trim();
      if (dateStr && isPublicHoliday(summary)) map[dateStr] = summary;
    }
  } catch (e) {
    console.warn("공휴일 조회 실패:", e);
  }
  Object.assign(map, MANUAL_HOLIDAYS);
  return map;
}

// =====================================================================
// 24절기 (2024~2028)
// =====================================================================
const SOLAR_TERMS: Record<string, string> = {
  '2024-01-06':'소한','2024-01-20':'대한','2024-02-04':'입춘','2024-02-19':'우수',
  '2024-03-05':'경칩','2024-03-20':'춘분','2024-04-04':'청명','2024-04-19':'곡우',
  '2024-05-05':'입하','2024-05-20':'소만','2024-06-05':'망종','2024-06-21':'하지',
  '2024-07-06':'소서','2024-07-22':'대서','2024-08-07':'입추','2024-08-22':'처서',
  '2024-09-07':'백로','2024-09-22':'추분','2024-10-08':'한로','2024-10-23':'상강',
  '2024-11-07':'입동','2024-11-22':'소설','2024-12-07':'대설','2024-12-21':'동지',
  '2025-01-05':'소한','2025-01-20':'대한','2025-02-03':'입춘','2025-02-18':'우수',
  '2025-03-05':'경칩','2025-03-20':'춘분','2025-04-04':'청명','2025-04-20':'곡우',
  '2025-05-05':'입하','2025-05-21':'소만','2025-06-05':'망종','2025-06-21':'하지',
  '2025-07-07':'소서','2025-07-22':'대서','2025-08-07':'입추','2025-08-23':'처서',
  '2025-09-07':'백로','2025-09-23':'추분','2025-10-08':'한로','2025-10-23':'상강',
  '2025-11-07':'입동','2025-11-22':'소설','2025-12-07':'대설','2025-12-22':'동지',
  '2026-01-05':'소한','2026-01-20':'대한','2026-02-04':'입춘','2026-02-19':'우수',
  '2026-03-05':'경칩','2026-03-20':'춘분','2026-04-05':'청명','2026-04-20':'곡우',
  '2026-05-05':'입하','2026-05-21':'소만','2026-06-06':'망종','2026-06-21':'하지',
  '2026-07-07':'소서','2026-07-23':'대서','2026-08-07':'입추','2026-08-23':'처서',
  '2026-09-08':'백로','2026-09-23':'추분','2026-10-08':'한로','2026-10-23':'상강',
  '2026-11-07':'입동','2026-11-22':'소설','2026-12-07':'대설','2026-12-22':'동지',
  '2027-01-06':'소한','2027-01-20':'대한','2027-02-04':'입춘','2027-02-18':'우수',
  '2027-03-06':'경칩','2027-03-21':'춘분','2027-04-05':'청명','2027-04-20':'곡우',
  '2027-05-06':'입하','2027-05-21':'소만','2027-06-06':'망종','2027-06-21':'하지',
  '2027-07-07':'소서','2027-07-23':'대서','2027-08-07':'입추','2027-08-23':'처서',
  '2027-09-08':'백로','2027-09-23':'추분','2027-10-08':'한로','2027-10-24':'상강',
  '2027-11-07':'입동','2027-11-22':'소설','2027-12-07':'대설','2027-12-22':'동지',
  '2028-01-06':'소한','2028-01-20':'대한','2028-02-04':'입춘','2028-02-19':'우수',
  '2028-03-05':'경칩','2028-03-20':'춘분','2028-04-04':'청명','2028-04-19':'곡우',
  '2028-05-05':'입하','2028-05-20':'소만','2028-06-05':'망종','2028-06-21':'하지',
  '2028-07-06':'소서','2028-07-22':'대서','2028-08-07':'입추','2028-08-22':'처서',
  '2028-09-07':'백로','2028-09-22':'추분','2028-10-07':'한로','2028-10-23':'상강',
  '2028-11-07':'입동','2028-11-22':'소설','2028-12-06':'대설','2028-12-21':'동지',
}

// =====================================================================
// 음력 변환
// =====================================================================
interface LunarYearInfo {
  start: string
  leapMonth: number
  months: number[]
}

const LUNAR_DATA: LunarYearInfo[] = [
  { start:'2023-01-22', leapMonth:2, months:[29,30,29,30,29,30,29,30,30,29,30,29,30] },
  { start:'2024-02-10', leapMonth:0, months:[29,30,29,29,30,29,30,29,30,30,29,30] },
  { start:'2025-01-29', leapMonth:6, months:[30,29,30,29,30,29,30,29,30,29,30,29,30] },
  { start:'2026-02-17', leapMonth:0, months:[30,29,30,29,30,29,30,29,30,29,30,30] },
  { start:'2027-02-07', leapMonth:0, months:[29,29,30,29,30,29,30,30,30,29,30,29] },
  { start:'2028-01-27', leapMonth:5, months:[30,29,30,29,30,29,29,30,29,30,29,30,29] },
  { start:'2029-02-13', leapMonth:0, months:[30,30,29,30,29,30,29,30,29,30,29,30] },
]

function getLunarDate(dateStr: string): { month: number; day: number; isLeap: boolean; lunarYear: number } | null {
  const date = new Date(dateStr + 'T00:00:00')

  for (let i = 0; i < LUNAR_DATA.length - 1; i++) {
    const cur = LUNAR_DATA[i]
    const next = LUNAR_DATA[i + 1]
    const startDate = new Date(cur.start + 'T00:00:00')
    const endDate = new Date(next.start + 'T00:00:00')
    if (date < startDate || date >= endDate) continue

    const diffMs = date.getTime() - startDate.getTime()
    let remaining = Math.floor(diffMs / 86400000)

    const leapMonth = cur.leapMonth
    const lunarYear = new Date(cur.start).getFullYear()

    for (let m = 0; m < cur.months.length; m++) {
      if (remaining < cur.months[m]) {
        let month: number
        let isLeap = false

        if (leapMonth === 0) {
          month = m + 1
        } else {
          if (m < leapMonth) {
            month = m + 1
          } else if (m === leapMonth) {
            month = leapMonth
            isLeap = true
          } else {
            month = m
          }
        }

        return { month, day: remaining + 1, isLeap, lunarYear }
      }
      remaining -= cur.months[m]
    }
  }
  return null
}

// =====================================================================
// 에러 메시지
// =====================================================================
function getKoreanErrorMessage(message: string): string {
  if (message.includes('uq_leave_requests_user_date_type') || message.includes('duplicate key'))
    return '해당 날짜에 이미 동일한 유형의 휴가 신청이 존재합니다.'
  if (message.includes('not found') || message.includes('No rows'))
    return '데이터를 찾을 수 없습니다.'
  if (message.includes('permission') || message.includes('policy'))
    return '접근 권한이 없습니다. 관리자에게 문의하세요.'
  if (message.includes('network') || message.includes('fetch'))
    return '네트워크 오류가 발생했습니다. 다시 시도해주세요.'
  return '오류가 발생했습니다. 다시 시도해주세요.'
}

type ModalMode = 'create' | 'edit'

// =====================================================================
// 메인 컴포넌트
// =====================================================================
export default function LeavePage() {
  const [role, setRole] = useState<string>('')
  const isAdmin = role === 'ADMIN'
  const isSubAdmin = role === 'SUBADMIN' // ✅ 추가
  const supabase = createClient()
  const year = new Date().getFullYear()
  const today = todayKST()

  const [balance, setBalance] = useState<LeaveBalance | null>(null)
  const [myRequests, setMyRequests] = useState<LeaveRequest[]>([])
  const [allRequests, setAllRequests] = useState<AllLeaveRequest[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [newWoNotifications, setNewWoNotifications] = useState<NewWoNotification[]>([]);
const [showNewWoModal, setShowNewWoModal] = useState(false);
const insertChannelRef = useRef<RealtimeChannel | null>(null);
const pageLoadTimeRef = useRef<string>(new Date().toISOString());

useEffect(() => {
  const channel = supabase
    .channel("wo_leavepage_insert_notify")
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "work_orders" }, (payload) => {
      const d = payload.new as Record<string, unknown>;
      const createdAt = String(d.created_at ?? "");
      if (createdAt && createdAt < pageLoadTimeRef.current) return;
      setNewWoNotifications((prev) => [{ id: String(d.id ?? ""), client_name: String(d.client_name ?? ""), product_name: String(d.product_name ?? ""), work_order_no: String(d.work_order_no ?? ""), order_date: String(d.order_date ?? ""), created_at: createdAt }, ...prev]);
      setShowNewWoModal(true);
      playNotificationSound();
    })
    .subscribe((status, err) => { console.log("🔔 [leavepage INSERT채널]", status, err ?? ""); });
  insertChannelRef.current = channel;
  return () => { supabase.removeChannel(channel); insertChannelRef.current = null; };
}, []); // eslint-disable-line

  const [success, setSuccess] = useState('')
  const [empId, setEmpId] = useState<string | null>(null)
  const [leaveExempt, setLeaveExempt] = useState(false) // 임원 등 연차 없음
  const [myUserId, setMyUserId] = useState<string | null>(null)
  const [myName, setMyName] = useState<string>('')
  const [employees, setEmployees] = useState<{id: string, name: string}[]>([])
  const [allBalances, setAllBalances] = useState<EmpLeaveBalance[]>([])
  const [showAllBalances, setShowAllBalances] = useState(false)
  const [leaveYear, setLeaveYear] = useState(new Date().getFullYear())
  const [editingBalance, setEditingBalance] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<{ total_days: number; override_reason: string }>({ total_days: 0, override_reason: '' })
  const [overrideSaving, setOverrideSaving] = useState(false)

  const [adminModalOpen, setAdminModalOpen] = useState(false)
  const [adminEmpId, setAdminEmpId] = useState('')
  const [adminDate, setAdminDate] = useState('')
  const [adminLeaveType, setAdminLeaveType] = useState('ANNUAL')
  const [adminNote, setAdminNote] = useState('')

  const [calMonth, setCalMonth] = useState(new Date().getMonth())
  const [calYear, setCalYear] = useState(new Date().getFullYear())

  const [holidays, setHolidays] = useState<Record<string, string>>({});
useEffect(() => {
  fetchKoreaHolidays(calYear, calMonth + 1).then(setHolidays);
}, [calYear, calMonth]);

  const [healthCerts, setHealthCerts] = useState<HealthCert[]>([])

  const [modalOpen, setModalOpen] = useState(false)
  const [modalMode, setModalMode] = useState<ModalMode>('create')
  const [modalDate, setModalDate] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [leaveType, setLeaveType] = useState('ANNUAL')
  const [note, setNote] = useState('')

  useEffect(() => { fetchData() }, [])
  useEffect(() => { fetchHealthCerts() }, [])
  useEffect(() => {
    if (isAdmin) fetchAllBalances()
    else if (isSubAdmin) fetchAllBalancesReadOnly()
  }, [leaveYear, isAdmin, isSubAdmin])

  // =====================================================================
  // 근로기준법 연차 계산
  // =====================================================================
  function calcLegalLeaveDays(hireDateStr: string | null | undefined, targetYear: number): number {
    if (!hireDateStr) return 0
    const hire = new Date(hireDateStr)
    const yearStart = new Date(targetYear, 0, 1)
    const yearEnd = new Date(targetYear, 11, 31)
    if (hire > yearEnd) return 0
    const diffMs = yearStart.getTime() - hire.getTime()
    const diffDays = diffMs / (1000 * 60 * 60 * 24)
    const yearsWorked = Math.floor(Math.floor(diffDays / 30.44) / 12)
    if (yearsWorked < 1) {
      const hireYear = hire.getFullYear()
      const hireMonth = hire.getMonth()
      const months = hireYear < targetYear ? 11 : Math.min(11 - hireMonth, 11)
      return Math.max(0, months)
    }
    if (yearsWorked < 3) return 15
    return Math.min(15 + Math.floor((yearsWorked - 1) / 2), 25)
  }

  // 회사 연차 규칙 (2026년~): 연차 1~3년 15일, 이후 3년마다 +1일, 최대 25일
  // employees.leave_career_start_year 미입력 직원은 기존 법정 계산 그대로 사용
  function calcCompanyLeaveDays(hireDateStr: string | null | undefined, targetYear: number, careerStartYear?: number | null): number {
    if (careerStartYear && targetYear >= 2026) {
      const n = targetYear - careerStartYear + 1
      if (n >= 1) return Math.min(15 + Math.floor((n - 1) / 3), 25)
    }
    return calcLegalLeaveDays(hireDateStr, targetYear)
  }

  // =====================================================================
  // 보건증 갱신일 조회
  // =====================================================================
  async function fetchHealthCerts() {
    try {
      const { data, error } = await supabase
        .from('employee_health_certs')
        .select('id, employee_id, exam_date, employees(name)')
        .order('exam_date', { ascending: false })

      if (error || !data) return

      const latestMap: Record<string, any> = {}
      for (const row of data) {
        if (!latestMap[row.employee_id]) latestMap[row.employee_id] = row
      }

      const certs: HealthCert[] = Object.values(latestMap).map((row: any) => {
        const exam = new Date(row.exam_date + 'T00:00:00')
        const renew = new Date(exam)
        renew.setFullYear(renew.getFullYear() + 1)
        return {
          id: row.id,
          employee_id: row.employee_id,
          employee_name: (row.employees as any)?.name ?? '알 수 없음',
          exam_date: row.exam_date,
          renew_date: renew.toISOString().split('T')[0],
        }
      })
      setHealthCerts(certs)
    } catch { /* employee_health_certs 접근 불가 시 무시 */ }
  }

  function getCertsForDate(dateStr: string): HealthCert[] {
    return healthCerts.filter(c => c.renew_date === dateStr)
  }

  // =====================================================================
  // 전체 직원 연차 현황 (ADMIN)
  // =====================================================================
  async function fetchAllBalances() {
    const thisYear = leaveYear
    const { data: empList } = await supabase
      .from('employees').select('id, name, hire_date, auth_user_id, leave_career_start_year')
      .is('resign_date', null).eq('leave_exempt', false).order('name')

    const { data: balList } = await supabase
      .from('leave_balance')
      .select('employee_id, total_granted, used_days, remaining_days, manual_override, override_reason')
      .eq('year', thisYear)
    const balMap: Record<string, any> = {}
    for (const b of (balList || [])) balMap[b.employee_id] = b

    const { data: reqList } = await supabase
      .from('leave_requests').select('user_id, leave_type')
      .gte('leave_date', `${thisYear}-01-01`).lte('leave_date', `${thisYear}-12-31`)

    const authToEmpMap: Record<string, string> = {}
    for (const e of (empList || [])) { if (e.auth_user_id) authToEmpMap[e.auth_user_id] = e.id }

    const usedMap: Record<string, number> = {}
    for (const r of (reqList || [])) {
      const eid = authToEmpMap[r.user_id] ?? r.user_id
      const t = r.leave_type?.toUpperCase()
      const days = (t==='ANNUAL'||t==='FRIDAY_OFF') ? 1 : (t==='HALF_AM'||t==='HALF_PM') ? 0.5 : 0
      usedMap[eid] = (usedMap[eid] || 0) + days
    }

    for (const e of (empList || [])) {
      if (!e.hire_date) continue
      const legalDays = calcCompanyLeaveDays(e.hire_date, thisYear, e.leave_career_start_year)
      const bal = balMap[e.id]
      const usedNow = usedMap[e.id] ?? 0
      if (!bal) {
        const { data: ins } = await supabase.from('leave_balance').insert({
          employee_id: e.id, user_id: e.auth_user_id, year: thisYear,
          total_granted: legalDays, used_days: usedNow,
          remaining_days: Math.max(0, legalDays - usedNow), manual_override: false,
        }).select().maybeSingle()
        if (ins) balMap[e.id] = ins
      } else if (!bal.manual_override && bal.total_granted !== legalDays) {
        await supabase.from('leave_balance').update({
          total_granted: legalDays, used_days: usedNow,
          remaining_days: Math.max(0, legalDays - usedNow),
        }).eq('employee_id', e.id).eq('year', thisYear)
        balMap[e.id] = { ...bal, total_granted: legalDays, used_days: usedNow, remaining_days: Math.max(0, legalDays - usedNow) }
      }
    }

    const result: EmpLeaveBalance[] = (empList || []).map((e: any) => {
      const bal = balMap[e.id]
      const total = bal?.total_granted ?? calcCompanyLeaveDays(e.hire_date, thisYear, e.leave_career_start_year)
      const used = usedMap[e.id] ?? (bal?.used_days ?? 0)
      return {
        employee_id: e.id, employee_name: e.name, hire_date: e.hire_date,
        career_start_year: e.leave_career_start_year ?? null,
        total_days: total, used_days: used, remaining_days: Math.max(0, total - used),
        manual_override: bal?.manual_override ?? false, override_reason: bal?.override_reason ?? '',
      }
    })
    setAllBalances(result)
  }


  // =====================================================================
  // 전체 직원 연차 현황 읽기 전용 (SUBADMIN / USER)
  // DB insert/update 없이 순수 조회만 수행
  // =====================================================================
  async function fetchAllBalancesReadOnly() {
    const thisYear = leaveYear
    const { data: empList } = await supabase
      .from('employees').select('id, name, hire_date, auth_user_id, leave_career_start_year')
      .is('resign_date', null).eq('leave_exempt', false).order('name')

    const { data: balList } = await supabase
      .from('leave_balance')
      .select('employee_id, total_granted, used_days, remaining_days, manual_override, override_reason')
      .eq('year', thisYear)
    const balMap: Record<string, any> = {}
    for (const b of (balList || [])) balMap[b.employee_id] = b

    const { data: reqList } = await supabase
      .from('leave_requests').select('user_id, leave_type')
      .gte('leave_date', `${thisYear}-01-01`).lte('leave_date', `${thisYear}-12-31`)

    const authToEmpMap: Record<string, string> = {}
    for (const e of (empList || [])) { if (e.auth_user_id) authToEmpMap[e.auth_user_id] = e.id }

    const usedMap: Record<string, number> = {}
    for (const r of (reqList || [])) {
      const eid = authToEmpMap[r.user_id] ?? r.user_id
      const t = r.leave_type?.toUpperCase()
      const days = (t==='ANNUAL'||t==='FRIDAY_OFF') ? 1 : (t==='HALF_AM'||t==='HALF_PM') ? 0.5 : 0
      usedMap[eid] = (usedMap[eid] || 0) + days
    }

    const result: EmpLeaveBalance[] = (empList || []).map((e: any) => {
      const bal = balMap[e.id]
      const total = bal?.total_granted ?? calcCompanyLeaveDays(e.hire_date, thisYear, e.leave_career_start_year)
      const used = usedMap[e.id] ?? (bal?.used_days ?? 0)
      return {
        employee_id: e.id, employee_name: e.name, hire_date: e.hire_date,
        career_start_year: e.leave_career_start_year ?? null,
        total_days: total, used_days: used, remaining_days: Math.max(0, total - used),
        manual_override: bal?.manual_override ?? false, override_reason: bal?.override_reason ?? '',
      }
    })
    setAllBalances(result)
  }
  async function saveManualOverride(targetEmpId: string) {
    if (overrideSaving) return
    setOverrideSaving(true)
    try {
      const emp = allBalances.find(b => b.employee_id === targetEmpId)
      if (!emp) return
      const total = editDraft.total_days
      const used = emp.used_days
      const { data: existing } = await supabase.from('leave_balance')
        .select('id').eq('employee_id', targetEmpId).eq('year', leaveYear).maybeSingle()
      const payload = {
        total_granted: total, used_days: used,
        remaining_days: Math.max(0, total - used),
        manual_override: true, override_reason: editDraft.override_reason || null,
      }
      if (existing) {
        const { error: e } = await supabase.from('leave_balance').update(payload).eq('id', existing.id)
        if (e) { alert('저장 오류: ' + e.message); return }
      } else {
        const { error: e } = await supabase.from('leave_balance').insert({ employee_id: targetEmpId, year: leaveYear, ...payload })
        if (e) { alert('저장 오류: ' + e.message); return }
      }
      setEditingBalance(null)
      await fetchAllBalances()
    } finally {
      setOverrideSaving(false)
    }
  }

  // =====================================================================
  // 데이터 로드
  // =====================================================================
  async function fetchData() {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return
    setMyUserId(user.id)

    const { data: roleData } = await supabase
      .from('user_roles').select('role').eq('user_id', user.id).maybeSingle()
    const currentRole = roleData?.role ?? ''
    setRole(currentRole)
    const currentIsAdmin = currentRole === 'ADMIN'

    const { data: empListAll } = await supabase
      .from('employees').select('id, name').eq('is_active', true).is('resign_date', null).eq('leave_input_hidden', false).order('name')
    setEmployees(empListAll || [])

    const { data: emp } = await supabase
      .from('employees').select('id, name, hire_date, leave_career_start_year, leave_exempt').eq('auth_user_id', user.id).single()

    if (!emp) {
      if (!currentIsAdmin && currentRole !== 'SUBADMIN') { setError('직원 정보가 없습니다. 관리자에게 직원등록을 요청하세요.'); return }
    } else {
      setEmpId(emp.id)
      setMyName(emp.name ?? '')
      setLeaveExempt(!!emp.leave_exempt)
      const year_str = String(year)

      let { data: bal } = await supabase
        .from('leave_balance')
        .select('total_granted, used_days, remaining_days')
        .eq('employee_id', emp.id).eq('year', year).maybeSingle()

      if (!bal && emp.hire_date && !emp.leave_exempt) {
        const legalDays = calcCompanyLeaveDays(emp.hire_date, year, emp.leave_career_start_year)
        const { data: inserted } = await supabase.from('leave_balance').insert({
          employee_id: emp.id, user_id: user.id, year,
          total_granted: legalDays, used_days: 0,
          remaining_days: legalDays, manual_override: false,
        }).select('total_granted, used_days, remaining_days').maybeSingle()
        bal = inserted
      }

      const { data: reqs } = await supabase
        .from('leave_requests').select('*')
        .eq('user_id', user.id).order('leave_date', { ascending: false })
      setMyRequests(reqs || [])

      const used = (reqs || [])
        .filter((r: any) => r.leave_date?.startsWith(year_str))
        .reduce((s: number, r: any) => {
          const t = r.leave_type?.toUpperCase()
          return s + ((t==='ANNUAL'||t==='FRIDAY_OFF') ? 1 : (t==='HALF_AM'||t==='HALF_PM') ? 0.5 : 0)
        }, 0)
      const totalDays = bal?.total_granted ?? 0
      setBalance({ total_days: totalDays, used_days: used, remaining_days: Math.max(0, totalDays - used) })
    }

    const { data: allReqs } = await supabase
      .from('leave_requests').select('*').order('leave_date', { ascending: false })
    if (allReqs) {
      setAllRequests(allReqs.map((r: any) => ({ ...r, is_mine: r.user_id === user.id })))
    }

    if (currentIsAdmin) await fetchAllBalances()
    else if (currentRole === 'SUBADMIN') await fetchAllBalancesReadOnly()
  }

  // ✅ SUBADMIN은 클릭 자체가 비활성화되므로 isFuture 로직 유지
  const isFuture = (d: string) => isAdmin || d >= today

  function openCreateModal(dateStr: string) {
    if (!isFuture(dateStr)) return
    if (isAdmin) {
      setAdminDate(dateStr); setAdminEmpId(employees[0]?.id || '')
      setAdminLeaveType('ANNUAL'); setAdminNote(''); setAdminModalOpen(true)
      return
    }
    // ✅ SUBADMIN은 신청 모달 열지 않음
    if (isSubAdmin) return

    const existing = myRequests.find((r) => r.leave_date === dateStr)
    if (existing) { openEditModal(existing); return }
    setModalMode('create'); setModalDate(dateStr)
    setLeaveType('ANNUAL'); setNote(''); setEditingId(null); setModalOpen(true)
  }

  function openEditModal(req: LeaveRequest) {
    setModalMode('edit'); setModalDate(req.leave_date)
    setLeaveType(req.leave_type); setNote(req.note || '')
    setEditingId(req.id); setModalOpen(true)
  }

  function closeModal() { setModalOpen(false); setEditingId(null) }

  async function handleSubmit() {
    if (!modalDate || !myUserId) return
    setLoading(true); setError(''); setSuccess('')
    if (modalMode === 'create') {
      const days = LEAVE_TYPE_DAYS[leaveType]
      if (balance && days > 0 && days > balance.remaining_days) {
        setError('잔여 연차가 부족합니다.'); setLoading(false); return
      }
      const { error: e } = await supabase.from('leave_requests').insert([{
        user_id: myUserId, employee_name: myName,
        leave_type: leaveType, leave_date: modalDate, note: note || null,
      }])
      if (e) { setError(getKoreanErrorMessage(e.message)); setLoading(false); return }
      setSuccess(`${modalDate} 휴가 신청이 완료되었습니다.`)
    } else {
      const { error: e } = await supabase.from('leave_requests')
        .update({ leave_type: leaveType, note: note || null }).eq('id', editingId)
      if (e) { setError(getKoreanErrorMessage(e.message)); setLoading(false); return }
      setSuccess(`${modalDate} 휴가 신청이 수정되었습니다.`)
    }
    closeModal(); setLoading(false); fetchData()
  }

      async function handleAdminSubmit() {
        if (!adminDate || !adminEmpId) return
        setLoading(true); setError(''); setSuccess('')
        console.log('adminEmpId:', adminEmpId)  // ← 추가
        const { data: empData, error: empErr } = await supabase
          .from('employees').select('auth_user_id, name').eq('id', adminEmpId).single()
        console.log('empData:', empData, 'empErr:', empErr)  // ← 추가

        if (!empData?.name) {
          setError('직원 정보를 불러오지 못했습니다. 다시 시도해주세요.')
          setLoading(false)
          return
        }
        const { error: e } = await supabase.from('leave_requests').insert([{
          user_id: empData.auth_user_id ?? myUserId,
          employee_name: empData.name,
          employee_id: adminEmpId,
          leave_type: adminLeaveType, leave_date: adminDate, note: adminNote || null,
        }])

        if (e) { setError(e.message); setLoading(false); return }


    setSuccess(`${adminDate} 휴가 입력이 완료되었습니다.`)
    setAdminModalOpen(false); setLoading(false); fetchData()
  }

  async function handleAdminDelete(id: string) {
    if (!confirm('이 휴가 기록을 삭제하시겠습니까?')) return
    await supabase.from('leave_requests').delete().eq('id', id)
    fetchData()
  }

  async function handleDelete(id: string) {
    if (!confirm('신청을 삭제하시겠습니까?')) return
    await supabase.from('leave_requests').delete().eq('id', id)
    fetchData()
  }

  // =====================================================================
  // 달력 렌더링
  // =====================================================================
  function renderCalendar() {
    const firstDay = new Date(calYear, calMonth, 1).getDay()
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate()
    const monthStr = `${calYear}-${String(calMonth + 1).padStart(2, '0')}`
    const monthLeaves = allRequests.filter((r) => r.leave_date.startsWith(monthStr))
    const cells: React.ReactNode[] = []

    for (let i = 0; i < firstDay; i++) {
      cells.push(<div key={`e${i}`} className="rounded-xl border border-gray-100 bg-gray-50/60 min-h-[110px]" />)
    }

    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${monthStr}-${String(d).padStart(2, '0')}`
      const dayLeaves = monthLeaves.filter((r) => r.leave_date === dateStr)
      const isToday = dateStr === today
      const dow = new Date(calYear, calMonth, d).getDay()
      const isSun = dow === 0; const isSat = dow === 6
      
      const isHoliday = !!holidays[dateStr]
const holidayName = holidays[dateStr] || ''

      const isRed = isSun || isHoliday
      // ✅ SUBADMIN은 날짜 클릭 비활성화
      const clickable = isFuture(dateStr) && !isSubAdmin
      const certsDue = getCertsForDate(dateStr)
      const solarTerm = SOLAR_TERMS[dateStr] || ''
      const lunar = getLunarDate(dateStr)

      let lunarStr = ''
      let lunarIsMonthStart = false
      if (lunar) {
        lunarIsMonthStart = lunar.day === 1
        if (lunarIsMonthStart) {
          lunarStr = lunar.isLeap ? `윤${lunar.month}` : `음${lunar.month}월`
        } else {
          lunarStr = `${lunar.day}`
        }
      }

      cells.push(
        <div
          key={d}
          onClick={() => clickable && openCreateModal(dateStr)}
          className={[
            'rounded-xl border min-h-[110px] p-1.5 flex flex-col gap-0.5 transition-all duration-150',
            isToday ? 'border-blue-400 bg-blue-50 shadow-sm ring-1 ring-blue-300'
              : isHoliday ? 'border-red-200 bg-red-50/40'
              : 'border-gray-200 bg-white',
            clickable ? 'cursor-pointer hover:border-blue-300 hover:shadow-md hover:bg-blue-50/30'
              : 'opacity-45 cursor-default',
          ].join(' ')}
        >
          <div className="flex items-start justify-between gap-0.5">
            <div className="flex flex-col items-center shrink-0 min-w-[28px]">
              <span className={[
                'text-sm font-bold w-7 h-7 flex items-center justify-center rounded-full',
                isToday ? 'bg-blue-500 text-white'
                  : isRed ? 'text-red-500'
                  : isSat ? 'text-blue-500'
                  : 'text-gray-700',
              ].join(' ')}>{d}</span>
              {lunarStr && (
                <span className={`text-[9px] leading-tight text-center ${
                  lunarIsMonthStart ? 'text-amber-600 font-bold' : 'text-gray-400'
                }`}>
                  {lunarStr}
                </span>
              )}
            </div>

            <div className="flex flex-col items-end gap-0.5 min-w-0 flex-1">
              {holidayName && (
                <span className="text-[9px] font-medium text-red-500 bg-red-100 rounded px-1 py-0.5 truncate max-w-[66px]" title={holidayName}>
                  {holidayName}
                </span>
              )}
              {solarTerm && (
                <span className="text-[9px] font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded px-1 py-0.5">
                  {solarTerm}
                </span>
              )}
              {dayLeaves.length > 0 && (
                <span className="text-[10px] font-medium text-gray-400 bg-gray-100 rounded-full px-1.5 py-0.5">
                  {dayLeaves.length}명
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-0.5 mt-0.5">
            {dayLeaves.map((lv) =>
              lv.is_mine ? (
                <div key={lv.id}
                  className={`flex items-center gap-1 px-1.5 py-[3px] rounded-md text-white text-[11px] font-semibold leading-tight ${MY_BG[lv.leave_type]}`}
                  title={`${lv.employee_name} · ${LEAVE_TYPE_LABEL[lv.leave_type]}${lv.note ? ` · ${lv.note}` : ''}`}
                >
                  <span className="shrink-0 text-[9px]">★</span>
                  <span className="truncate min-w-0">{lv.employee_name}</span>
                  <span className="shrink-0 text-white/60 text-[9px]">·</span>
                  <span className="shrink-0 text-white/90">{LEAVE_TYPE_SHORT[lv.leave_type]}</span>
                </div>
              ) : (
                <div key={lv.id}
                  className={`flex items-center gap-1 px-1.5 py-[3px] rounded-md text-[11px] font-medium leading-tight ${OTHER_STYLE[lv.leave_type]}`}
                  title={`${lv.employee_name} · ${LEAVE_TYPE_LABEL[lv.leave_type]}${lv.note ? ` · ${lv.note}` : ''}`}
                >
                  <span className="truncate min-w-0">{lv.employee_name}</span>
                  <span className="shrink-0 opacity-40 text-[9px]">·</span>
                  <span className="shrink-0">{LEAVE_TYPE_SHORT[lv.leave_type]}</span>
                  {/* ✅ 삭제 버튼은 ADMIN만 */}
                  {isAdmin && (
                    <button onClick={(e) => { e.stopPropagation(); handleAdminDelete(lv.id) }}
                      className="shrink-0 text-red-400 hover:text-red-600 text-[9px] ml-0.5 font-bold">✕</button>
                  )}
                </div>
              )
            )}

            {certsDue.map((cert) => (
              <div key={`cert-${cert.id}`}
                onClick={(e) => e.stopPropagation()}
                className="health-cert-badge flex items-center gap-1 px-1.5 py-[3px] rounded-md text-[11px] font-semibold leading-tight bg-emerald-500 text-white"
                title={`${cert.employee_name} 보건증 갱신일 (검사일: ${cert.exam_date})`}
              >
                <span className="shrink-0">🏥</span>
                <span className="truncate min-w-0">{cert.employee_name}</span>
                <span className="shrink-0 text-white/70 text-[9px]">·</span>
                <span className="shrink-0">보건증</span>
              </div>
            ))}
          </div>
        </div>
      )
    }
    return cells
  }

  // =====================================================================
  // 렌더
  // =====================================================================
  return (
    <div className="min-h-screen bg-gray-50">
      {showNewWoModal && newWoNotifications.length > 0 && (
  <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4">
    <div className="w-full max-w-[480px] rounded-2xl border border-orange-200 bg-white shadow-2xl overflow-hidden">
      <div className="flex items-center justify-between gap-3 bg-orange-500 px-5 py-4">
        <div className="flex items-center gap-2">
          <span className="text-2xl animate-bounce">🔔</span>
          <div><div className="text-base font-bold text-white">새 작업지시서 도착!</div><div className="text-xs text-orange-100">새 주문이 등록됐습니다</div></div>
        </div>
        <span className="rounded-full bg-white/20 px-2.5 py-0.5 text-sm font-bold text-white">{newWoNotifications.length}건</span>
      </div>
      <div className="max-h-[320px] overflow-y-auto divide-y divide-slate-100">
        {newWoNotifications.map((n, idx) => (
          <div key={n.id} className="px-5 py-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-slate-800 truncate">{n.client_name}</div>
                <div className="text-sm text-slate-600 truncate mt-0.5">{n.product_name}</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  <span className="text-[11px] text-slate-400 font-mono">{n.work_order_no}</span>
                  <span className="text-[11px] text-slate-400">· 주문일 {n.order_date}</span>
                </div>
              </div>
              {idx === 0 && <span className="shrink-0 rounded-full bg-orange-100 border border-orange-200 px-2 py-0.5 text-[11px] font-semibold text-orange-700">NEW</span>}
            </div>
          </div>
        ))}
      </div>
      <div className="border-t border-slate-100 px-5 py-3 flex gap-2">
        <button className="flex-1 rounded-xl bg-orange-500 py-2.5 text-sm font-bold text-white hover:bg-orange-600" onClick={() => { setShowNewWoModal(false); setNewWoNotifications([]); }}>확인 ({newWoNotifications.length}건)</button>
        <button className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-600 hover:bg-slate-50" onClick={() => setShowNewWoModal(false)}>나중에</button>
      </div>
    </div>
  </div>
)}
      <style>{`
        @keyframes healthPulse {
          0%,100% { opacity:1; box-shadow:0 0 0 0 rgba(16,185,129,0.6); }
          50% { opacity:0.82; box-shadow:0 0 0 5px rgba(16,185,129,0); }
        }
        .health-cert-badge { animation: healthPulse 1.6s ease-in-out infinite; }
      `}</style>

      {/* 헤더 */}
      <div className="max-w-screen-xl mx-auto px-6 pt-8 pb-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 mb-5">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">연차 / 반차 / 병가 신청</h1>
            {/* ✅ SUBADMIN 안내 문구 */}
            <p className="text-sm text-gray-400 mt-0.5">
              {isSubAdmin
                ? '전체 직원 연차 현황을 조회할 수 있습니다 (부관리자)'
                : '날짜를 클릭하여 신청하거나 수정할 수 있습니다'}
            </p>
          </div>
          <div className={`flex gap-3 shrink-0${leaveExempt ? ' hidden' : ''}`}>
            {[
              { label:'부여 연차', value:balance?.total_days??0, color:'text-blue-600', ring:'ring-blue-200 bg-blue-50' },
              { label:'사용 연차', value:balance?.used_days??0, color:'text-orange-500', ring:'ring-orange-200 bg-orange-50' },
              { label:'잔여 연차', value:balance?.remaining_days??0, color:'text-emerald-600', ring:'ring-emerald-200 bg-emerald-50' },
            ].map((item) => (
              <div key={item.label} className={`rounded-2xl ring-1 px-5 py-3 text-center ${item.ring}`}>
                <p className="text-[11px] text-gray-400 mb-0.5">{item.label}</p>
                <p className={`text-2xl font-bold ${item.color}`}>
                  {item.value}<span className="text-xs font-normal text-gray-400 ml-0.5">일</span>
                </p>
              </div>
            ))}
          </div>
        </div>
        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm mb-4 flex justify-between items-center">
            <span>{error}</span><button onClick={() => setError('')} className="text-red-400 hover:text-red-600 ml-4">✕</button>
          </div>
        )}
        {success && (
          <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-xl text-sm mb-4 flex justify-between items-center">
            <span>{success}</span><button onClick={() => setSuccess('')} className="text-green-400 hover:text-green-600 ml-4">✕</button>
          </div>
        )}
      </div>

      {/* ✅ 전체 직원 연차 현황 — ADMIN/SUBADMIN/USER 모두 조회 가능, 수정은 ADMIN만 */}
      <div className="max-w-screen-xl mx-auto px-6 pb-4">
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm">
          <button onClick={() => { if (!showAllBalances && !isAdmin && !isSubAdmin && allBalances.length === 0) fetchAllBalancesReadOnly(); setShowAllBalances(!showAllBalances) }}
            className="w-full flex items-center justify-between px-5 py-3.5 hover:bg-gray-50 transition-colors rounded-2xl">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-gray-800">👑 전체 직원 연차 현황</span>
              <span className="text-xs text-gray-400 bg-gray-100 px-2 py-0.5 rounded-full">{allBalances.length}명</span>
              <span className="text-[10px] text-indigo-500 bg-indigo-50 px-2 py-0.5 rounded-full">입사일 기준 자동</span>
            </div>
            <div className="flex items-center gap-3">
              {/* ✅ 연도 선택은 ADMIN만 */}
              {isAdmin && (
                <select value={leaveYear} onClick={e => e.stopPropagation()} onChange={e => setLeaveYear(Number(e.target.value))}
                  className="border border-gray-200 rounded-lg px-2.5 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white">
                  {[year+1, year, year-1].map(y => <option key={y} value={y}>{y}년</option>)}
                </select>
              )}
              {!isAdmin && (
                <span className="text-sm text-gray-400 font-medium">{leaveYear}년</span>
              )}
              <span className="text-gray-400 text-sm">{showAllBalances ? '▲' : '▼'}</span>
            </div>
          </button>
          {showAllBalances && (
            <div className="border-t border-gray-100 px-5 py-4">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-200">
                      <th className="text-left py-2 px-3 text-xs font-semibold text-gray-500">직원</th>
                      <th className="text-center py-2 px-3 text-xs font-semibold text-blue-600">부여 연차</th>
                      <th className="text-center py-2 px-3 text-xs font-semibold text-orange-500">사용 연차</th>
                      <th className="text-center py-2 px-3 text-xs font-semibold text-emerald-600">잔여 연차</th>
                      <th className="text-left py-2 px-3 text-xs font-semibold text-gray-400">사용률</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {allBalances.length === 0 ? (
                      <tr><td colSpan={5} className="text-center py-6 text-gray-400 text-xs">연차 데이터가 없습니다.</td></tr>
                    ) : (
                      [...allBalances].sort((a,b) => a.employee_name.localeCompare(b.employee_name,'ko')).map((b) => {
                        const pct = b.total_days > 0 ? Math.round(b.used_days / b.total_days * 100) : 0
                        const barColor = pct>=90 ? 'bg-red-400' : pct>=70 ? 'bg-orange-400' : 'bg-emerald-400'
                        const isEditing = editingBalance === b.employee_id
                        return (
                          <tr key={b.employee_id} className="hover:bg-gray-50 align-top">
                            <td className="py-2.5 px-3">
                              <div className="font-semibold text-gray-800">
                                {b.employee_name}
                                {b.career_start_year && leaveYear - b.career_start_year + 1 >= 1 && (
                                  <span className="ml-1 text-xs font-medium text-indigo-500">({leaveYear - b.career_start_year + 1}년차)</span>
                                )}
                              </div>
                              {b.hire_date && (
                                <div className="text-[10px] text-gray-400 mt-0.5">
                                  입사 {b.hire_date?.slice(0,10)}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 text-center">
                              {/* ✅ 수정 UI는 ADMIN만 */}
                              {isAdmin && isEditing ? (
                                <div className="flex flex-col gap-1.5 items-center">
                                  <input type="number" value={editDraft.total_days} min={0} max={365} autoFocus
                                    onChange={e => setEditDraft(d => ({...d, total_days: Number(e.target.value)}))}
                                    className="w-16 text-center border-2 border-blue-400 rounded-lg px-2 py-1 text-sm font-bold focus:outline-none" />
                                  <input type="text" value={editDraft.override_reason} placeholder="사유 (선택)"
                                    onChange={e => setEditDraft(d => ({...d, override_reason: e.target.value}))}
                                    className="w-32 text-xs border border-gray-200 rounded-lg px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-300" />
                                  <div className="flex gap-1">
                                  <button onClick={() => saveManualOverride(b.employee_id)}
                                      disabled={overrideSaving}
                                      className="text-[10px] bg-blue-600 text-white px-2.5 py-1 rounded-lg hover:bg-blue-700 font-medium disabled:opacity-60">{overrideSaving ? '저장 중...' : '저장'}</button>
                                    <button onClick={() => setEditingBalance(null)}
                                      className="text-[10px] bg-gray-100 text-gray-600 px-2.5 py-1 rounded-lg hover:bg-gray-200">취소</button>
                                  </div>
                                </div>
                              ) : (
                                <div className="flex items-center justify-center gap-1.5">
                                  <span className="font-bold text-blue-600">
                                    {b.total_days > 0
                                      ? <>{b.total_days}<span className="text-xs font-normal text-gray-400 ml-0.5">일</span></>
                                      : <span className="text-xs text-gray-300">미설정</span>}
                                  </span>
                                  {b.manual_override
                                    ? <span title={b.override_reason||'수동조정'} className="text-[9px] text-amber-600 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded cursor-help">🔒수동</span>
                                    : <span className="text-[9px] text-indigo-400 bg-indigo-50 px-1.5 py-0.5 rounded">자동</span>}
                                  {/* ✅ ✏️ 수정 버튼은 ADMIN만 표시 */}
                                  {isAdmin && (
                                    <button onClick={() => { setEditingBalance(b.employee_id); setEditDraft({ total_days: b.total_days, override_reason: b.override_reason||'' }) }}
                                      className="text-[11px] text-gray-400 hover:text-blue-600 hover:bg-blue-50 px-1.5 py-0.5 rounded transition-colors">✏️</button>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-center font-bold text-orange-500">
                              {b.used_days > 0 ? <>{b.used_days}<span className="text-xs font-normal text-gray-400 ml-0.5">일</span></> : <span className="text-gray-300">-</span>}
                            </td>
                            <td className="py-2.5 px-3 text-center font-bold text-emerald-600">
                              {b.total_days > 0 ? <>{b.remaining_days}<span className="text-xs font-normal text-gray-400 ml-0.5">일</span></> : <span className="text-xs text-gray-300">-</span>}
                            </td>
                            <td className="py-2.5 px-3">
                              <div className="flex items-center gap-2">
                                <div className="flex-1 bg-gray-100 rounded-full h-2 min-w-[80px]">
                                  <div className={`${barColor} h-2 rounded-full transition-all`} style={{width:`${Math.min(pct,100)}%`}} />
                                </div>
                                <span className={`text-xs font-medium w-8 ${pct>=90?'text-red-500':pct>=70?'text-orange-500':'text-gray-500'}`}>{pct}%</span>
                              </div>
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                  {allBalances.length > 0 && (
                    <tfoot className="border-t-2 border-gray-200">
                      <tr className="bg-gray-50">
                        <td className="py-2.5 px-3 text-xs font-bold text-gray-600">합계</td>
                        <td className="py-2.5 px-3 text-center text-xs font-bold text-blue-600">{allBalances.reduce((s,b)=>s+b.total_days,0)}일</td>
                        <td className="py-2.5 px-3 text-center text-xs font-bold text-orange-500">{allBalances.reduce((s,b)=>s+b.used_days,0)}일</td>
                        <td className="py-2.5 px-3 text-center text-xs font-bold text-emerald-600">{allBalances.reduce((s,b)=>s+b.remaining_days,0)}일</td>
                        <td />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 달력 */}
      <div className="max-w-screen-xl mx-auto px-6 pb-8">
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-6">
          <div className="flex items-center justify-between mb-2">
            <button onClick={() => { if (calMonth===0){setCalMonth(11);setCalYear(calYear-1)}else setCalMonth(calMonth-1) }}
              className="w-9 h-9 flex items-center justify-center rounded-xl hover:bg-gray-100 text-gray-500 transition-colors">◀</button>

            <div className="flex flex-col items-center gap-2">
              <h3 className="text-xl font-bold text-gray-800">{calYear}년 {calMonth+1}월</h3>
              <div className="flex flex-wrap justify-center items-center gap-x-3 gap-y-1 text-xs text-gray-500">
                <span className="flex items-center gap-1">
                  <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-blue-500 text-white text-[8px]">★</span>
                  <span className="text-gray-400">내 일정</span>
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-3 h-3 rounded-sm bg-blue-100 border border-blue-300 inline-block" />
                  <span className="text-gray-400">팀원 일정</span>
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-3 h-3 rounded-sm bg-emerald-500 inline-block" />
                  <span className="text-gray-400">보건증 갱신</span>
                </span>
                <span className="flex items-center gap-1">
                  <span className="text-teal-700 text-[9px] font-bold bg-teal-50 border border-teal-200 rounded px-1">절기</span>
                </span>
                <span className="flex items-center gap-1">
                  <span className="text-amber-600 text-[9px] font-bold">음1월</span>
                  <span className="text-gray-400">음력</span>
                </span>
                <span className="w-px h-3 bg-gray-200" />
                {[
                  {color:'bg-blue-500',label:'연차'},{color:'bg-indigo-500',label:'오전반차'},
                  {color:'bg-violet-500',label:'오후반차'},{color:'bg-rose-500',label:'병가'},
                  {color:'bg-orange-500',label:'금휴'},{color:'bg-yellow-500',label:'경조사'},
                  {color:'bg-teal-500',label:'재택'},{color:'bg-cyan-600',label:'교육'},
                ].map(({color,label}) => (
                  <span key={label} className="flex items-center gap-1">
                    <span className={`w-2.5 h-2.5 rounded-full inline-block ${color}`} />{label}
                  </span>
                ))}
              </div>
            </div>

            <button onClick={() => { if (calMonth===11){setCalMonth(0);setCalYear(calYear+1)}else setCalMonth(calMonth+1) }}
              className="w-9 h-9 flex items-center justify-center rounded-xl hover:bg-gray-100 text-gray-500 transition-colors">▶</button>
          </div>

          {/* ✅ 역할별 안내 문구 */}
          <p className="text-xs text-blue-500 text-center mb-4">
            {isAdmin
              ? '📌 날짜를 클릭하여 직원 휴가를 입력할 수 있습니다 (관리자)'
              : isSubAdmin
              ? '📌 전체 직원 연차 현황을 조회할 수 있습니다 (부관리자)'
              : '📌 오늘 이후 날짜를 클릭하면 신청 / 수정할 수 있습니다'}
          </p>

          <div className="grid grid-cols-7 mb-2">
            {['일','월','화','수','목','금','토'].map((d,i) => (
              <div key={d} className={`text-center text-xs font-semibold py-2 tracking-wide
                ${i===0?'text-red-400':i===6?'text-blue-400':'text-gray-400'}`}>{d}</div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-1.5">{renderCalendar()}</div>
        </div>

        {/* 내 신청 내역 */}
        <div className="mt-5 bg-white rounded-2xl border border-gray-200 shadow-sm p-5">
          <h4 className="text-sm font-semibold text-gray-700 mb-3">내 신청 내역</h4>
          {myRequests.length === 0 ? (
            <p className="text-center text-gray-400 text-sm py-8">신청 내역이 없습니다.</p>
          ) : (
            <div className="space-y-2">
              {myRequests.map((req) => {
                const canEdit = isAdmin || isFuture(req.leave_date)
                return (
                  <div key={req.id} className={`flex items-center justify-between px-4 py-3 rounded-xl border
                    ${canEdit ? 'border-gray-200 bg-gray-50' : 'border-gray-100 bg-gray-50 opacity-50'}`}>
                    <div className="flex items-center gap-3">
                      <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${MY_BG[req.leave_type]}`} />
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-gray-800">{req.leave_date}</span>
                          {!isAdmin && !isFuture(req.leave_date) && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-400">지난 날짜</span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 mt-0.5">
                          {LEAVE_TYPE_LABEL[req.leave_type]}
                          {req.note && <span className="text-gray-400"> · {req.note}</span>}
                        </p>
                      </div>
                    </div>
                    {/* ✅ 수정/삭제 버튼: ADMIN과 USER만, SUBADMIN 제외 */}
                    {canEdit && !isSubAdmin && (
                      <div className="flex items-center gap-3 shrink-0">
                        <button onClick={() => openEditModal(req)} className="text-xs text-blue-500 hover:text-blue-700 font-medium">수정</button>
                        <span className="text-gray-200 text-sm">|</span>
                        <button onClick={() => handleDelete(req.id)} className="text-xs text-red-400 hover:text-red-600 font-medium">삭제</button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* ADMIN 휴가 입력 모달 */}
      {adminModalOpen && isAdmin && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-bold text-gray-900">👑 관리자 - 휴가 입력</h3>
              <button onClick={() => setAdminModalOpen(false)} className="text-gray-400 hover:text-gray-600 text-lg">✕</button>
            </div>
            <div className="bg-blue-50 border border-blue-200 rounded-xl px-3 py-2.5 mb-4">
              <p className="text-sm font-semibold text-blue-700">📅 {adminDate}</p>
            </div>
            <div className="mb-3">
              <label className="block text-sm font-medium text-gray-700 mb-1">직원 선택</label>
              <select value={adminEmpId} onChange={e => setAdminEmpId(e.target.value)}
                className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                {employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            </div>
            <div className="mb-3">
              <label className="block text-sm font-medium text-gray-700 mb-2">휴가 유형</label>
              <LeaveTypePicker name="adminLeaveType" value={adminLeaveType} onChange={setAdminLeaveType} />
            </div>
            <div className="mb-5">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                사유 {adminLeaveType==='SPECIAL' ? <span className="text-red-500">* (경조사는 필수)</span> : '(선택)'}
              </label>
              {adminLeaveType==='SPECIAL' && (
                <p className="text-xs text-yellow-600 bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mb-2">⭐ 경조사 휴가는 연차 차감 없이 유급 처리됩니다.</p>
              )}
                            {adminLeaveType.startsWith('REMOTE') && (
                <p className="text-xs text-teal-600 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2 mb-2">🏠 재택근무는 연차 차감 없이 처리됩니다.</p>
              )}
              {adminLeaveType.startsWith('EDU') && (
                <p className="text-xs text-cyan-700 bg-cyan-50 border border-cyan-200 rounded-lg px-3 py-2 mb-2">📚 교육은 연차 차감 없이 처리됩니다.</p>
              )}
              <textarea value={adminNote} onChange={e => setAdminNote(e.target.value)} rows={2}
                placeholder={adminLeaveType==='SPECIAL' ? '예: 본인결혼, 부모상, 자녀출산 등' : '관리자 입력'}
                className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none" />
            </div>
            <div className="flex gap-2">
              <button onClick={() => setAdminModalOpen(false)}
                className="flex-1 border border-gray-300 text-gray-600 py-2.5 rounded-xl text-sm hover:bg-gray-50">취소</button>
              <button onClick={handleAdminSubmit} disabled={loading||!adminEmpId}
                className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold py-2.5 rounded-xl text-sm">
                {loading ? '입력 중...' : '휴가 입력'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 신청 / 수정 모달 */}
      {modalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-bold text-gray-900">{modalMode==='create' ? '휴가 신청' : '휴가 수정'}</h3>
              <button onClick={closeModal} className="text-gray-400 hover:text-gray-600 text-lg">✕</button>
            </div>
            <div className="bg-blue-50 border border-blue-200 rounded-xl px-3 py-2.5 mb-4">
              <p className="text-sm font-semibold text-blue-700">📅 {modalDate}</p>
            </div>
            {(() => {
              const others = allRequests.filter(r => r.leave_date===modalDate && !r.is_mine)
              if (!others.length) return null
              return (
                <div className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5 mb-4">
                  <p className="text-xs font-semibold text-amber-700 mb-1">⚠️ 같은 날 팀원 휴가</p>
                  {others.map(r => <p key={r.id} className="text-xs text-amber-600">{r.employee_name}: {LEAVE_TYPE_SHORT[r.leave_type]}</p>)}
                </div>
              )
            })()}
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-2">휴가 유형</label>
              <LeaveTypePicker name="leaveType" value={leaveType} onChange={setLeaveType} />
              {leaveType==='SPECIAL' && (
                <p className="text-xs text-yellow-600 bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mt-2">⭐ 경조사 휴가는 연차 차감 없이 유급 처리됩니다.</p>
              )}
                            {leaveType.startsWith('REMOTE') && (
                <p className="text-xs text-teal-600 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2 mt-2">🏠 재택근무는 연차 차감 없이 처리됩니다.</p>
              )}
              {leaveType.startsWith('EDU') && (
                <p className="text-xs text-cyan-700 bg-cyan-50 border border-cyan-200 rounded-lg px-3 py-2 mt-2">📚 교육은 연차 차감 없이 처리됩니다.</p>
              )}
            </div>
            <div className="mb-5">
              <label className="block text-sm font-medium text-gray-700 mb-1">사유 (선택)</label>
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="개인사정"
                className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none" />
            </div>


            <div className="flex gap-2">
              <button onClick={closeModal}
                className="flex-1 border border-gray-300 text-gray-600 py-2.5 rounded-xl text-sm hover:bg-gray-50">취소</button>
              {modalMode === 'edit' && editingId && (
                <button onClick={async () => { closeModal(); await handleDelete(editingId) }}
                  disabled={loading}
                  className="flex-1 border border-red-300 text-red-500 py-2.5 rounded-xl text-sm hover:bg-red-50">
                  삭제
                </button>
              )}
              <button onClick={handleSubmit} disabled={loading}
                className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold py-2.5 rounded-xl text-sm">
                {loading ? (modalMode==='create' ? '신청 중...' : '수정 중...')
                                   : modalMode==='create' ? '신청' : '수정 완료'}
              </button>
            </div>


          </div>
        </div>
      )}
    </div>
  )
}
//실제 사용페이지