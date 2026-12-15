// lib/leave/promotionTemplate.ts
// 연차 사용촉진(근로기준법 제61조) 통보 메일 제목·본문 템플릿.
// 확인 링크: 발송 시 서버에서 NEXT_PUBLIC_SITE_URL + /leave-notice/{confirm_token} 을 넘긴다.
// 미리보기 등 링크가 없을 때는 {{CONFIRM_URL}} 플레이스홀더로 표시된다.

export const CONFIRM_URL_PLACEHOLDER = '{{CONFIRM_URL}}'

// 발신 정보 — 담당자·연락처는 서버 환경변수 LEAVE_PROMO_CONTACT_NAME / LEAVE_PROMO_CONTACT_PHONE 에서 넘긴다.
export const COMPANY_NAME = '주식회사 보누스메이트'

export type PromotionContact = { name?: string | null; phone?: string | null }

function contactLines(contact?: PromotionContact): string[] {
  const lines = [COMPANY_NAME]
  const n = contact?.name?.trim()
  const p = contact?.phone?.trim()
  if (n) lines.push(`담당자: ${n}`)
  if (p) lines.push(`연락처: ${p}`)
  return lines
}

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

// 1차: 사용시기 지정 촉구 (근로기준법 제61조 제1항 제1호)
// 회신 기한은 도달(수령) 시점부터 계산하므로 본문에 고정 날짜를 쓰지 않는다.
export function buildStage1Email(p: {
  name: string
  year: number
  baseDate: string       // 산정 기준일 = 발송일 (YYYY-MM-DD, KST)
  grantedDays: number
  usedDays: number
  remainingDays: number
  confirmUrl?: string    // 없으면 {{CONFIRM_URL}}
  contact?: PromotionContact
}): PromotionEmail {
  const n = fmtDays(p.remainingDays)
  const subject = `[연차 사용시기 지정 촉구] ${p.name}님 ${p.year}년 잔여 연차 ${n}일`
  const body = [
    `${p.name}님, 안녕하세요.`,
    ``,
    `${COMPANY_NAME}는 근로기준법 제61조 제1항 제1호에 따라 미사용 연차유급휴가의 사용시기 지정을 아래와 같이 촉구합니다.`,
    ``,
    `■ 연차유급휴가 현황`,
    `- 대상 연도: ${p.year}년`,
    `- 산정 기준일: ${p.baseDate}`,
    `- 부여 연차: ${fmtDays(p.grantedDays)}일`,
    `- 사용 연차: ${fmtDays(p.usedDays)}일`,
    `- 미사용 연차: ${n}일`,
    `- 사용 기한: ${p.year}년 12월 31일`,
    ``,
    `본 통보를 받은 날부터 10일 이내에 미사용 연차유급휴가의 사용시기를 정하여 회사에 통보해 주시기 바랍니다.`,
    `기한 내에 사용시기를 통보하지 않은 연차유급휴가에 대해서는 근로기준법 제61조 제1항 제2호에 따라 회사가 사용시기를 정하여 서면으로 통보할 예정입니다.`,
    `회사가 법정 사용촉진 절차를 적법하게 이행하고 연차 사용을 보장하였음에도 근로자가 휴가를 사용하지 않아 소멸한 경우에는 관계 법령에 따라 미사용 연차유급휴가에 대한 보상 의무가 면제될 수 있습니다.`,
    ``,
    `아래 링크에서 본 통보의 수령을 확인하고 연차 사용계획을 제출해 주시기 바랍니다.`,
    `[통보 내용 확인 및 사용계획 제출] ${p.confirmUrl || CONFIRM_URL_PLACEHOLDER}`,
    ``,
    `수령 확인은 연차 사용계획 제출 또는 미사용 연차수당에 대한 권리 포기를 의미하지 않습니다.`,
    `연차일수에 차이가 있거나 사용계획 제출에 어려움이 있는 경우 회사 담당자에게 문의해 주시기 바랍니다.`,
    ``,
    ...contactLines(p.contact),
  ].join('\n')
  return { subject, body }
}

// 2차 지정 통보의 사용일 단위 표기 (planValidation 의 PlanUnit 과 같은 값)
export type DesignatedItem = { date: string; unit: 'FULL' | 'AM' | 'PM' }
const UNIT_TEXT: Record<DesignatedItem['unit'], string> = { FULL: '종일', AM: '오전 반차', PM: '오후 반차' }

// 2차: 사용일 지정 통보 (근로기준법 제61조 제1항 제2호)
export function buildStage2Email(p: {
  name: string
  year: number
  stage1Date: string            // 1차 촉구일 (YYYY-MM-DD, KST)
  remainingDays: number         // 현재 미사용 연차
  employeeDesignatedDays: number // 근로자가 사용시기를 지정한 미사용 연차
  designatedDays: number        // 회사 지정 대상 연차
  plan: DesignatedItem[]        // 회사 지정 사용일
  confirmUrl?: string           // 없으면 {{CONFIRM_URL}}
  contact?: PromotionContact
}): PromotionEmail {
  const d = fmtDays(p.designatedDays)
  const subject = `[연차 사용일 지정 통보] ${p.name}님 ${p.year}년 미사용 연차 ${d}일`
  const items = [...p.plan].sort((a, b) => a.date.localeCompare(b.date))
  const body = [
    `${p.name}님, 안녕하세요.`,
    ``,
    `${COMPANY_NAME}는 근로기준법 제61조 제1항 제2호에 따라 사용시기가 지정되지 않은 미사용 연차유급휴가의 사용일을 아래와 같이 지정하여 통보합니다.`,
    ``,
    `■ 연차 사용촉진 현황`,
    `- 대상 연도: ${p.year}년`,
    `- 1차 촉구일: ${p.stage1Date}`,
    `- 현재 미사용 연차: ${fmtDays(p.remainingDays)}일`,
    `- 근로자가 사용시기를 지정한 미사용 연차: ${fmtDays(p.employeeDesignatedDays)}일`,
    `- 회사 지정 대상 연차: ${d}일`,
    `- 사용 기한: ${p.year}년 12월 31일`,
    ``,
    `■ 회사 지정 연차 사용일`,
    ...items.map((i) => `${fmtDateWithWeekday(i.date)} · ${UNIT_TEXT[i.unit]}`),
    `합계: ${d}일`,
    ``,
    `위에 지정된 휴가일은 유급휴가일입니다. 해당 휴가시간 동안에는 출근하거나 업무를 수행하지 마시고 자유롭게 휴가를 사용하시기 바랍니다.`,
    `회사는 지정된 휴가시간 동안 근로를 요청하거나 근로제공을 수령하지 않을 예정입니다.`,
    `회사가 근로기준법 제61조에 따른 사용촉진 절차를 적법하게 이행하고 휴가 사용을 보장하였음에도 근로자가 휴가를 사용하지 않아 소멸한 경우에는 관계 법령에 따라 미사용 연차유급휴가에 대한 보상 의무가 면제될 수 있습니다.`,
    `지정된 휴가일에 변경이 필요한 사정이 있는 경우에는 사전에 회사 담당자와 협의해 주시기 바랍니다.`,
    ``,
    `아래 링크에서 본 통보 내용의 수령을 확인해 주시기 바랍니다.`,
    `[통보 내용 수령 확인] ${p.confirmUrl || CONFIRM_URL_PLACEHOLDER}`,
    ``,
    `수령 확인은 통보 내용을 받았다는 사실을 확인하기 위한 것으로, 근로자의 법정 권리를 포기한다는 의미가 아닙니다.`,
    ``,
    ...contactLines(p.contact),
  ].join('\n')
  return { subject, body }
}
