// lib/leave/calcRemaining.ts
// 연차 사용촉진 기능 전용 공통 계산 함수.
// 기존 화면(app/leave/page.tsx, app/admin/employees/page.tsx)은 이 파일을 쓰지 않으며, 계산식은 기존 화면과 동일하게 유지한다.

// =====================================================================
// 근로기준법 연차 계산
// 원본: app/leave/page.tsx:423-440 (calcLegalLeaveDays) — 로직 변경 없이 복사
// =====================================================================
export function calcLegalLeaveDays(hireDateStr: string | null | undefined, targetYear: number): number {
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
// 원본: app/leave/page.tsx:444-450 (calcCompanyLeaveDays) — 로직 변경 없이 복사
export function calcCompanyLeaveDays(hireDateStr: string | null | undefined, targetYear: number, careerStartYear?: number | null): number {
  if (careerStartYear && targetYear >= 2026) {
    const n = targetYear - careerStartYear + 1
    if (n >= 1) return Math.min(15 + Math.floor((n - 1) / 3), 25)
  }
  return calcLegalLeaveDays(hireDateStr, targetYear)
}

// =====================================================================
// 사용일 가중치 — 기존 화면과 동일 (app/leave/page.tsx:516, app/admin/employees/page.tsx:233)
// ANNUAL·FRIDAY_OFF = 1, HALF_AM·HALF_PM = 0.5, 그 외 0
// =====================================================================
export function leaveWeight(type: string | null | undefined): number {
  const t = type?.toUpperCase()
  return (t === 'ANNUAL' || t === 'FRIDAY_OFF') ? 1 : (t === 'HALF_AM' || t === 'HALF_PM') ? 0.5 : 0
}

export type LeaveRequestLite = {
  employee_id: string | null
  user_id: string | null
  leave_type: string | null
}

export type EmployeeLite = {
  id: string
  auth_user_id: string | null
}

// employee_id 우선, null이면 user_id → employees.auth_user_id 로 매핑.
// status 필터 없음 (기존 화면과 동일). 연도 범위 필터는 호출하는 쪽 조회 조건에서 처리.
export function computeUsedMap(requests: LeaveRequestLite[], employees: EmployeeLite[]): Record<string, number> {
  const authToEmp: Record<string, string> = {}
  for (const e of employees) { if (e.auth_user_id) authToEmp[e.auth_user_id] = e.id }
  const usedMap: Record<string, number> = {}
  for (const r of requests) {
    const eid = r.employee_id ?? (r.user_id ? authToEmp[r.user_id] : undefined)
    if (!eid) continue
    usedMap[eid] = (usedMap[eid] || 0) + leaveWeight(r.leave_type)
  }
  return usedMap
}

export function computeRemaining(totalGranted: number, used: number): number {
  return Math.max(0, totalGranted - used)
}

// 재직 판정: resign_date 가 null 이거나 오늘(KST, YYYY-MM-DD)보다 뒤면 재직
export function isEmployed(resignDate: string | null | undefined, todayKST: string): boolean {
  return !resignDate || resignDate > todayKST
}
