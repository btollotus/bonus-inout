// lib/leave/promotionTemplate.ts
// 연차 사용촉진(근로기준법 제61조) 통보 메일 제목·본문 템플릿.
// 확인 링크는 {{CONFIRM_URL}} 플레이스홀더로만 둔다 (3단계 발송 시 실제 URL로 치환).

export const CONFIRM_URL_PLACEHOLDER = '{{CONFIRM_URL}}'

// YYYY-MM-DD 문자열에 n일을 더한 YYYY-MM-DD 반환 (달력 날짜 계산만, 시간대 영향 없음)
export function addDaysYMD(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + n))
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

function fmtDays(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)))
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']
function fmtDateWithWeekday(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return `${ymd} (${WEEKDAYS[w]})`
}

export type PromotionEmail = { subject: string; body: string }

export function buildStage1Email(p: {
  name: string
  year: number
  remainingDays: number
  replyDeadline: string // YYYY-MM-DD (KST)
}): PromotionEmail {
  const n = fmtDays(p.remainingDays)
  const subject = `[연차 사용시기 지정 촉구] ${p.name}님 ${p.year}년 잔여 연차 ${n}일`
  const body = [
    `${p.name}님, 안녕하세요.`,
    ``,
    `근로기준법 제61조(연차 유급휴가의 사용 촉진)에 따라 미사용 연차의 사용 시기 지정을 요청드립니다.`,
    ``,
    `■ 대상 연도: ${p.year}년`,
    `■ 잔여 연차: ${n}일`,
    `■ 사용 기한: ${p.year}-12-31`,
    ``,
    `본 메일 수신 후 10일 이내(${p.replyDeadline})에 사용 시기를 정하여 회사에 통보해 주시기 바랍니다. 통보하지 않으면 회사가 사용일을 지정하여 통보하며, 지정일에 사용하지 않은 연차는 근로기준법 제61조에 따라 소멸하고 보상되지 않습니다.`,
    ``,
    `아래 링크에서 본 통보 내용을 확인하고 사용 계획을 회신해 주시기 바랍니다.`,
    `[확인했습니다] ${CONFIRM_URL_PLACEHOLDER}`,
    ``,
    `발신: 주식회사 보누스메이트`,
  ].join('\n')
  return { subject, body }
}

export function buildStage2Email(p: {
  name: string
  year: number
  designatedDates: string[] // YYYY-MM-DD 목록
}): PromotionEmail {
  const subject = `[연차 사용일 지정 통보] ${p.name}님 ${p.year}년 연차 사용일 안내`
  const dates = [...p.designatedDates].sort()
  const body = [
    `${p.name}님, 안녕하세요.`,
    ``,
    `${p.year}년 미사용 연차에 대하여 사용 시기 지정 촉구 후 정해진 기한 내에 사용 시기 통보가 없어, 근로기준법 제61조에 따라 회사가 아래와 같이 연차 사용일을 지정하여 통보합니다.`,
    ``,
    `■ 지정 사용일 (${dates.length}일)`,
    ...dates.map((d) => `  - ${fmtDateWithWeekday(d)}`),
    ``,
    `지정일에 출근하시더라도 회사는 근로를 제공받지 않으며, 해당 연차는 사용한 것으로 처리됩니다.`,
    `지정일에 사용하지 않은 연차는 근로기준법 제61조에 따라 소멸하고 보상되지 않습니다.`,
    ``,
    `아래 링크에서 본 통보 내용을 확인해 주시기 바랍니다.`,
    `[확인했습니다] ${CONFIRM_URL_PLACEHOLDER}`,
    ``,
    `발신: 주식회사 보누스메이트`,
  ].join('\n')
  return { subject, body }
}
