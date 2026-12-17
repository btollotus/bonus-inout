# 연차 사용촉진 — 1차 자동 발송 (Vercel Cron) 보고

- 작성일: 2026-12-15 (KST)
- 하지 않은 것: commit/push, DB 조회·변경, 실제 발송, cron 호출, Vercel 로그인
- 검증: `.next` 삭제 → `npx tsc --noEmit` 통과(exit 0) → `npx next build` 통과(exit 0)
  - 새 라우트 `/api/cron/leave-promotion-stage1`, `/api/leave-promotion/auto-send-status` 생성 확인
- DB 변경 없음. SQL 초안도 없습니다. 기존 컬럼만 씁니다: `sent_by`, `send_status`, `parent_notice_id` 등.

---

## 1. 파일

### 새 파일
| 파일 | 내용 |
|---|---|
| `lib/leave/stage1Send.ts` | 1차 발송 공용 로직. 기존 `send/route.ts`의 법정 검증, 기존 통보 조회, pending 기록 → Resend → 결과 기록을 **그대로 옮김** |
| `app/api/cron/leave-promotion-stage1/route.ts` | 자동 발송 cron |
| `app/api/leave-promotion/auto-send-status/route.ts` | `GET` (requireAdmin). 반환 `{ ok, enabled: LEAVE_PROMO_AUTO_SEND === 'on' }` |
| `report_leave_promotion_autosend.md` | 이 보고서 |

### 수정한 기존 파일
```
 app/admin/hr/LeavePromotionTab.tsx    | 16 ++++++-
 app/api/leave-promotion/send/route.ts | 84 ++++++-----------------------------
 vercel.json                           |  4 ++
```

## 2. cron 동작 (`app/api/cron/leave-promotion-stage1/route.ts`)

처리 순서:
1. **CRON_SECRET 확인.** `auto-stock-out`과 같은 코드입니다: `!process.env.CRON_SECRET || authHeader !== \`Bearer ${CRON_SECRET}\`` → 401 `{ error: 'Unauthorized' }`.
2. **켜짐 확인.** `LEAVE_PROMO_AUTO_SEND !== 'on'`이면 `{ skipped: 'disabled' }`를 반환합니다. 환경변수가 없으면 꺼진 것으로 봅니다.
3. **기간 확인.** 오늘(`todayKST()`)이 `{올해}-07-01 ~ 07-10` 밖이면 `{ skipped: 'out_of_window', today }`를 반환합니다. 올해는 KST 날짜의 연도입니다.
4. **직원 처리.** employees 전체를 이름순으로 돌며 아래 순서로 판정합니다. 한 명에서 오류가 나도 try/catch로 다음 직원을 계속 처리합니다.

| 순서 | 조건 | 결과 |
|---|---|---|
| 1 | 퇴사(`isEmployed` 거짓, resign_date ≤ 오늘) | 제외. 명단 없이 인원수만 셈 |
| 2 | `leave_exempt = true` | 건너뜀 "연차 적용 제외" |
| 3 | email 없음 | 건너뜀 "직원 이메일 없음" |
| 4 | **입사 1년 미만** | **별도 일정 대상** (발송 안 함) |
| 5 | 올해 legal 1차 중 `send_status='sent'` 또는 도달(received_at) 행이 있음 | 건너뜀 "이미 발송됨" → **중복 발송 방지** |
| 6 | 10분 이내에 만든 `pending` 행이 있음 | 건너뜀 "발송 진행 중" (동시 실행 방지) |
| 7 | `legalStage1Errors`(수동 발송과 같은 함수: 기간·재직·제외·이메일·잔여>0) 위반 | 건너뜀, 사유 문구는 수동 발송과 같음 |
| 8 | 통과 | `sendStage1Notice` (mode='legal', **sent_by='auto-cron'**) → 성공 또는 실패 |

5. **요약 메일.** 처리가 끝나면 `bonusmate@naver.com`으로 1통을 Resend로 보냅니다.
   - 제목: `[연차촉진 자동발송] {오늘} 성공 n · 실패 n · 건너뜀 n · 별도 n`
   - 본문: 성공, 실패, 건너뜀, 별도 일정 목록과 각 사유, 퇴사자 수
   - disabled나 out_of_window로 끝난 경우에는 보내지 않습니다.
6. **응답.** `{ today, year, sent, failed, skipped, separate, resigned, summary_mail }`를 반환합니다.

### 판단해서 정한 부분
| 항목 | 정한 방식 | 이유 |
|---|---|---|
| 입사 1년 미만 판정 | `오늘(KST) < 입사일의 1년 뒤 같은 날짜` (문자열 비교) | 제61조 제2항(1년 미만 월 단위 연차)은 촉진 일정이 따로라서, 발송 시점에 1년이 안 된 직원을 뺍니다. 2/29 입사는 다음 해 3/1부터 1년 이상으로 봅니다 |
| hire_date가 없는 직원 | 1년 미만으로 보지 않고 다음 조건으로 넘김 | 판정할 근거가 없습니다. leave_balance가 없으면 부여 0 → "잔여 없음"으로 건너뜁니다 |
| "이미 sent" 기준 | 같은 연도 legal 1차 중 **sent 또는 도달**된 행이 하나라도 있으면 건너뜀 | 지시서 조건 그대로입니다. failed 행이나 오래된 pending 행만 있으면 재시도하고, 수동 재발송과 같이 최초 통보(`parent_notice_id`)에 연결합니다 |
| 동시 실행 방지 | 10분 이내 pending 행이 있으면 건너뜀 | Vercel이 같은 cron을 거의 동시에 두 번 호출하는 경우를 막기 위해서입니다. 10분 뒤에도 pending이면 실패로 보고 다음 실행에서 재시도합니다 |
| 발송 간격 | 직원 사이 600ms 대기 | Resend의 초당 요청 제한을 넘지 않기 위해서입니다. 제한 값 자체는 확인하지 않았습니다 |
| 실행 시간 | `maxDuration = 60` | 직원 1명당 약 1~1.5초(조회 3~4회 + 발송 + 대기)로 잡으면 40명 안팎까지 60초 안에 끝납니다. 시간 안에 못 끝난 직원은 다음 날 실행 때 이어서 보냅니다(이미 보낸 직원은 건너뜀). 요금제별 상한은 **미확인** |
| 요약 메일 | 기간 안이면 매일 보냄. 모두 건너뛴 날도 보냄 | 지시서의 "끝나면 1통"입니다. 연간 최대 10통입니다 |
| 퇴사자 | 명단 없이 인원수만 | 과거 퇴사자가 모두 목록에 나오는 것을 막기 위해서입니다 |
| 2차 | 자동 발송 없음 | 지시서 범위 밖입니다 |

## 3. 기존 파일 str_replace와 줄 단위 영향 분석

### 3-1. `app/api/leave-promotion/send/route.ts` (수동 발송) — 공용 함수 호출로 교체, **동작 변화 없음**

**str_replace ① import (12~19줄)**
- `randomBytes`, `isEmployed`, `buildStage1Email`, `promoContact`, `sendResendEmail`, `textToHtml`, `LINK_LABEL`을 뺐습니다. 모두 `stage1Send.ts`로 옮겨 갔습니다.
- `stage1Send.ts`의 함수 4개를 import합니다.
- 영향: 없음. 같은 값을 공용 파일에서 씁니다.

**str_replace ② 본문 (54~79줄)**

| 줄 | 이전 | 이후 | 영향 |
|---|---|---|---|
| 54~55 | 법정 조건 5개를 직접 검사 | `legalStage1Errors(...)` | 조건, 순서, 문구가 같습니다. 400 응답 형식 `{ok,error,errors}`도 같습니다 |
| 57~62 | notices를 직접 조회해 도달 시 거부하고 root를 연결 | `loadPrevLegalStage1` + `rootNoticeId` | 조회 조건(직원·연도·stage 1·legal, created_at 오름차순)과 거부 문구가 같습니다. select에 `send_status`를 추가했지만 수동 발송은 이 값을 쓰지 않습니다 |
| 65~66 | `to`, `sentBy` | 그대로 | 없음 |
| 68~71 | 토큰 생성, 메일 작성, pending insert, Resend, 결과 update | `sendStage1Notice(...)` | 옮긴 코드가 같습니다. insert 실패는 throw → 기존 catch에서 500. 결과 기록 오류 로그 태그 `[leave-promotion/send]`도 같습니다 |
| 73~79 | 응답 | `sent.noticeId`, `sent.messageId`, `sent.resultSaved` | **응답 필드 이름과 값이 같습니다**: 502 `{ok:false, notice_id, error:'메일 발송 실패: …'}`, 성공 시 `{ok, notice_id, mode, to, message_id, resend, result_saved}` |

- 유일한 순서 차이: 이전에는 토큰과 메일 본문을 `sentBy` 조회보다 **먼저** 만들었고, 이제는 `sendStage1Notice` 안에서 `sentBy` 조회 **뒤에** 만듭니다. 둘 다 DB에 쓰기 전의 메모리 작업이라 결과는 같습니다.

### 3-2. `vercel.json`
- `crons` 배열에 `{ "path": "/api/cron/leave-promotion-stage1", "schedule": "0 0 1-10 7 *" }`를 추가했습니다(6~11줄).
- 기존 `auto-stock-out` 항목과 `functions`는 그대로입니다.
- 일정: 7월 1~10일 매일 UTC 00:00 = KST 09:00.

### 3-3. `app/admin/hr/LeavePromotionTab.tsx` (표시만)

| 줄 | 변경 | 영향 |
|---|---|---|
| 193~201 | `autoSend` 상태를 두고, 처음 열 때 `/api/leave-promotion/auto-send-status`를 1회 조회 | 실패하면 "확인 불가"로 표시. 기존 데이터 조회와 관계없음 |
| 407~412 | "자동 발송 없음 — 모든 발송은 버튼 클릭으로만" 문구를 `자동 발송: 켜짐/꺼짐 (LEAVE_PROMO_AUTO_SEND)` 표시로 교체 | 켜짐은 녹색. 기존 문구는 자동 발송이 생기면 사실과 달라지므로 교체했습니다 |

- 그 밖의 버튼, 조회, 계산은 바뀌지 않았습니다.

## 4. Vercel 요금제 cron 제한 — **미확인**

- `vercel whoami` 결과: CLI 59.3.0이 설치되어 있지만 **로그아웃 상태("미연결")**입니다. 로그인은 시도하지 않았습니다. 그래서 프로젝트 요금제와 현재 cron 사용량은 **미확인**입니다.
- 이번 변경 후 이 프로젝트의 cron은 **2개**(`auto-stock-out` 매일 1회, `leave-promotion-stage1` 7/1~7/10 매일 1회)입니다. 두 항목 모두 하루 1회를 넘지 않습니다.
- 확인 방법:
  1. Vercel 대시보드 → 팀 Settings → Billing에서 요금제(Hobby/Pro)를 확인합니다.
  2. 같은 페이지나 Vercel 문서 "Cron Jobs → Usage & Pricing"에서 해당 요금제의 cron 개수 상한, 최소 주기, 실행 시각 정확도를 확인합니다.
     - Hobby는 하루 1회 주기만 허용하고 실행 시각이 정확하지 않을 수 있다고 알려져 있지만, 이 내용도 **미확인**이니 문서로 확인해 주세요.
  3. 배포한 뒤 프로젝트 → Settings → **Cron Jobs**에 두 경로가 모두 보이는지 확인합니다. 제한을 넘으면 배포가 실패하거나 경고가 나오므로 **Deployments의 빌드 로그**를 확인합니다.
  4. 실행 기록은 Cron Jobs 화면의 "View Logs" 또는 Logs에서 경로 `/api/cron/leave-promotion-stage1`로 필터해 봅니다.
- 함수 실행 시간 상한(`maxDuration = 60` 허용 여부)도 요금제 문서로 확인이 필요합니다(**미확인**).
- Vercel 환경변수에 `CRON_SECRET`이 이미 있어야 합니다(auto-stock-out이 쓰는 값). `LEAVE_PROMO_AUTO_SEND`는 운영 개시 때 `on`으로 추가합니다. 없으면 꺼진 상태입니다.

## 5. 테스트 절차 (로컬, 날짜 우회 경로 없음)

> ⚠️ **7/1~7/10에는 로컬에서 `LEAVE_PROMO_AUTO_SEND=on`으로 호출하지 마세요.** 로컬도 운영 DB와 Resend를 쓰면 실제 직원에게 발송됩니다. 아래 절차는 오늘(12/15)처럼 기간 밖에서만 안전합니다.

1. `.env.local`에 `CRON_SECRET`이 있는지 확인합니다. 값은 출력하지 말고 존재 여부만 봅니다. `LEAVE_PROMO_AUTO_SEND`는 **없는 상태**로 둡니다.
2. `npm run dev`
3. **401 확인:**
   ```bash
   curl -s -i http://localhost:3000/api/cron/leave-promotion-stage1 | head -1        # 401
   curl -s -H "Authorization: Bearer wrong" http://localhost:3000/api/cron/leave-promotion-stage1   # {"error":"Unauthorized"}
   ```
4. **disabled 확인:**
   ```bash
   curl -s -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/leave-promotion-stage1
   # → {"skipped":"disabled"}
   ```
5. **out_of_window 확인:** `.env.local`에 `LEAVE_PROMO_AUTO_SEND=on`을 넣고 dev 서버를 재시작한 뒤 같은 호출을 합니다.
   ```
   → {"skipped":"out_of_window","today":"2026-12-15"}
   ```
   확인이 끝나면 **바로 `LEAVE_PROMO_AUTO_SEND` 줄을 지우고** dev 서버를 재시작합니다.
6. **관리자 탭 확인:** 인사관리 → 📨 연차촉진 상단에 4번 상태에서는 "자동 발송: 꺼짐", 5번 상태에서는 "켜짐"(녹색)이 보이는지 확인합니다.
7. **수동 발송 회귀 확인:** 기존과 같이 🧪 테스트 발송을 1건 보내(받는 주소는 관리자 메일) 메일 수신, 통보 기록, 링크 확인이 이전과 같은지 봅니다. legal 발송 버튼은 12월이라 기간 밖 오류("법정 1차 촉구 기간 … 아닙니다")가 이전과 같이 나와야 합니다.

- 이 범위에서는 대상 선정, 발송, 요약 메일이 실제로 동작하는지는 확인할 수 없습니다. 날짜를 우회하는 경로를 만들지 않았기 때문입니다.
- 첫 운영 실행(2027-07-01 09:00 KST) 뒤에 요약 메일과 아래 쿼리로 확인하는 것을 권합니다.
  ```sql
  select e.name, n.send_status, n.sent_by, n.parent_notice_id,
         n.created_at at time zone 'Asia/Seoul' as created_kst,
         n.sent_at at time zone 'Asia/Seoul' as sent_kst, n.send_error
  from public.leave_promotion_notices n join public.employees e on e.id = n.employee_id
  where n.stage = 1 and n.mode = 'legal' and n.leave_year = 2027
  order by n.created_at;
  ```

---

## 부록: 수정한 기존 파일 diff 전체

```diff
diff --git a/app/admin/hr/LeavePromotionTab.tsx b/app/admin/hr/LeavePromotionTab.tsx
index 6ef69b0..8ead792 100644
--- a/app/admin/hr/LeavePromotionTab.tsx
+++ b/app/admin/hr/LeavePromotionTab.tsx
@@ -190,6 +190,15 @@ export default function LeavePromotionTab() {
     supabase.auth.getUser().then(({ data }) => setAdminEmail(data?.user?.email ?? ''))
   }, [supabase])
 
+  // 1차 자동 발송(cron) 상태 — 서버 환경변수 LEAVE_PROMO_AUTO_SEND (읽기 전용 표시)
+  const [autoSend, setAutoSend] = useState<boolean | null>(null)
+  useEffect(() => {
+    fetch('/api/leave-promotion/auto-send-status')
+      .then((r) => r.json())
+      .then((j) => setAutoSend(j?.ok ? !!j.enabled : null))
+      .catch(() => setAutoSend(null))
+  }, [])
+
   useEffect(() => {
     let active = true
     async function load() {
@@ -395,7 +404,12 @@ export default function LeavePromotionTab() {
             {years.map((y) => <option key={y} value={y}>{y}년</option>)}
           </select>
           <button type="button" onClick={reload} className="text-xs px-2 py-1 rounded-md border border-gray-300 bg-white hover:bg-gray-50">새로고침</button>
-          <span className="text-xs text-gray-500">자동 발송 없음 — 모든 발송은 버튼 클릭으로만</span>
+          <span
+            className={`text-xs px-2 py-0.5 rounded-md border ${autoSend ? 'border-green-300 bg-green-50 text-green-700' : 'border-gray-300 bg-white text-gray-600'}`}
+            title="7/1~7/10 매일 09:00(KST) 법정 1차 자동 발송. 2차는 자동 발송 없음"
+          >
+            자동 발송: {autoSend === null ? '확인 불가' : autoSend ? '켜짐' : '꺼짐'} (LEAVE_PROMO_AUTO_SEND)
+          </span>
         </div>
 
         {/* 법정 시기 안내 */}
diff --git a/app/api/leave-promotion/send/route.ts b/app/api/leave-promotion/send/route.ts
index aba2764..b3c5f61 100644
--- a/app/api/leave-promotion/send/route.ts
+++ b/app/api/leave-promotion/send/route.ts
@@ -10,17 +10,13 @@
 // created_at 은 DB default. reply_deadline 은 도달 확정 시 계산하므로 여기서 채우지 않는다.
 
 import { NextResponse } from 'next/server'
-import { randomBytes } from 'crypto'
 import { requireAdmin } from '@/lib/auth/require-admin'
 import { todayKST } from '@/lib/utils/date'
-import { isEmployed } from '@/lib/leave/calcRemaining'
-import { buildStage1Email } from '@/lib/leave/promotionTemplate'
 import {
-  EMAIL_RE, UUID_RE, adminLabel, loadEmployee, loadLeaveStatus, promoContact,
-  sendResendEmail, serviceClient, siteUrl, textToHtml,
+  EMAIL_RE, UUID_RE, adminLabel, loadEmployee, loadLeaveStatus, serviceClient, siteUrl,
 } from '@/lib/leave/promoServer'
-
-const LINK_LABEL = '통보 내용 확인 및 사용계획 제출'
+// 검증·발송 순서는 자동 발송(cron)과 공용 — lib/leave/stage1Send.ts
+import { legalStage1Errors, loadPrevLegalStage1, rootNoticeId, sendStage1Notice } from '@/lib/leave/stage1Send'
 
 export async function POST(req: Request) {
   const auth = await requireAdmin()
@@ -55,83 +51,31 @@ export async function POST(req: Request) {
 
     let parentNoticeId: string | null = null
     if (mode === 'legal') {
-      const errors: string[] = []
-      if (today < `${leaveYear}-07-01` || today > `${leaveYear}-07-10`) {
-        errors.push(`법정 1차 촉구 기간(${leaveYear}-07-01 ~ ${leaveYear}-07-10)이 아닙니다. (오늘 ${today})`)
-      }
-      if (!isEmployed(emp.resign_date, today)) errors.push('재직 중인 직원이 아닙니다.')
-      if (emp.leave_exempt) errors.push('연차 적용 제외(leave_exempt) 직원입니다.')
-      if (!emp.email?.trim()) errors.push('직원 이메일이 없습니다.')
-      if (!(status.remaining > 0)) errors.push(`잔여 연차가 없습니다. (잔여 ${status.remaining}일)`)
+      const errors = legalStage1Errors(emp, status, leaveYear, today)
       if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })
 
       // 기존 legal 1차 통보 확인 → 도달 건이 있으면 거부, 없으면 최초 통보에 연결(재발송)
-      const { data: prev, error: prevErr } = await sb
-        .from('leave_promotion_notices')
-        .select('id, parent_notice_id, received_at, created_at')
-        .eq('employee_id', emp.id).eq('leave_year', leaveYear).eq('stage', 1).eq('mode', 'legal')
-        .order('created_at', { ascending: true })
-      if (prevErr) throw new Error(prevErr.message)
-      if ((prev || []).some((n) => n.received_at)) {
+      const prev = await loadPrevLegalStage1(sb, emp.id, leaveYear)
+      if (prev.some((n) => n.received_at)) {
         return NextResponse.json({ ok: false, error: '이미 도달(수령 확인 또는 종이 교부)된 1차 통보가 있습니다.' }, { status: 400 })
       }
-      const root = (prev || []).find((n) => !n.parent_notice_id) ?? (prev || [])[0]
-      parentNoticeId = root?.id ?? null
+      parentNoticeId = rootNoticeId(prev)
     }
 
-    const token = randomBytes(32).toString('hex')
-    const confirmUrl = `${base}/leave-notice/${token}`
-    const mail = buildStage1Email({
-      name: emp.name,
-      year: leaveYear,
-      baseDate: today,
-      grantedDays: status.granted,
-      usedDays: status.used,
-      remainingDays: status.remaining,
-      confirmUrl,
-      contact: promoContact(),
-    })
-    const subject = mode === 'test' ? `[테스트] ${mail.subject}` : mail.subject
     const to = mode === 'test' ? testEmail : emp.email!.trim()
     const sentBy = await adminLabel(sb, auth.userId)
 
-    // 1) pending 행 기록
-    const { data: inserted, error: insErr } = await sb
-      .from('leave_promotion_notices')
-      .insert({
-        employee_id: emp.id,
-        leave_year: leaveYear,
-        stage: 1,
-        mode,
-        remaining_days: status.remaining,
-        email_to: to,
-        email_subject: subject,
-        email_body: mail.body,
-        send_status: 'pending',
-        confirm_token: token,
-        sent_by: sentBy,
-        parent_notice_id: parentNoticeId,
-      })
-      .select('id')
-      .single()
-    if (insErr || !inserted) throw new Error(insErr?.message || '통보 기록 저장 실패')
-
-    // 2) 발송
-    const sent = await sendResendEmail({ to, subject, text: mail.body, html: textToHtml(mail.body, confirmUrl, LINK_LABEL) })
-
-    // 3) 결과 기록
-    const update = sent.ok
-      ? { send_status: 'sent', sent_at: new Date().toISOString(), provider_message_id: sent.id, send_error: null }
-      : { send_status: 'failed', send_error: sent.error.slice(0, 1000) }
-    const { error: updErr } = await sb.from('leave_promotion_notices').update(update).eq('id', inserted.id)
-    if (updErr) console.error('[leave-promotion/send] 결과 기록 오류:', updErr.message)
+    // pending 기록 → 발송 → 결과 기록 (lib/leave/stage1Send.ts)
+    const sent = await sendStage1Notice(sb, {
+      emp, status, leaveYear, mode, to, sentBy, parentNoticeId, today, base, logTag: 'leave-promotion/send',
+    })
 
     if (!sent.ok) {
-      return NextResponse.json({ ok: false, notice_id: inserted.id, error: `메일 발송 실패: ${sent.error}` }, { status: 502 })
+      return NextResponse.json({ ok: false, notice_id: sent.noticeId, error: `메일 발송 실패: ${sent.error}` }, { status: 502 })
     }
     return NextResponse.json({
-      ok: true, notice_id: inserted.id, mode, to, message_id: sent.id, resend: !!parentNoticeId,
-      result_saved: !updErr,
+      ok: true, notice_id: sent.noticeId, mode, to, message_id: sent.messageId, resend: !!parentNoticeId,
+      result_saved: sent.resultSaved,
     })
   } catch (e) {
     console.error('[leave-promotion/send] 오류:', e)
diff --git a/vercel.json b/vercel.json
index 51a86a5..c11e608 100644
--- a/vercel.json
+++ b/vercel.json
@@ -4,6 +4,10 @@
     {
       "path": "/api/cron/auto-stock-out",
       "schedule": "0 6 * * *"
+    },
+    {
+      "path": "/api/cron/leave-promotion-stage1",
+      "schedule": "0 0 1-10 7 *"
     }
   ],
   "functions": {
```
