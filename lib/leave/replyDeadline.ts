// lib/leave/replyDeadline.ts
// 연차 사용촉진 1차 통보의 회신 기한 계산 (순수 함수 — 서버·화면 공용)
//
// 규칙
// - 기산: 도달(수령) 시각(received_at)의 KST 날짜 "다음 날"을 1일째로 센다 (초일 불산입).
// - 10일째 되는 날이 기한. 그날이 토·일 또는 공휴일이면 그 다음 평일로 미룬다.
// - 도달 전에는 계산하지 않는다 (호출하는 쪽에서 received_at 이 있을 때만 호출).

import { utcToKSTDate } from '@/lib/utils/date'
import { addDaysYMD } from '@/lib/leave/promotionTemplate'

export const REPLY_DAYS = 10

export function weekdayOfYMD(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() // 0=일 … 6=토
}

export function isWeekendYMD(ymd: string): boolean {
  const w = weekdayOfYMD(ymd)
  return w === 0 || w === 6
}

// receivedDateKST: 도달일 (YYYY-MM-DD, KST)
// isHoliday: 공휴일 판정 함수 (없으면 토·일만 반영)
export function computeReplyDeadlineFromDate(
  receivedDateKST: string,
  isHoliday: (ymd: string) => boolean = () => false,
): string {
  let d = addDaysYMD(receivedDateKST, REPLY_DAYS)
  // 무한 루프 방지: 최대 30일까지만 미룬다
  for (let i = 0; i < 30 && (isWeekendYMD(d) || isHoliday(d)); i++) d = addDaysYMD(d, 1)
  return d
}

// receivedAtISO: timestamptz 문자열 (DB 값 또는 서버 시각)
export function computeReplyDeadline(
  receivedAtISO: string,
  isHoliday?: (ymd: string) => boolean,
): string {
  return computeReplyDeadlineFromDate(utcToKSTDate(receivedAtISO), isHoliday)
}
