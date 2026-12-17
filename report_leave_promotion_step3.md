# 연차 사용촉진 기능 — 3단계 보고 (1차 발송 + PIN 수령 확인 + 사용계획 제출 + 종이 교부)

- 작성일: 2026-12-15 (KST)
- 하지 않은 것: DB 조회·실행, 실제 메일 발송, commit/push, service_role PostgREST 직접 호출.
- 범위 밖이라 구현하지 않은 것: 2차 지정 통보 발송, 지정일 출근 알림, leave_requests 자동 생성.
- 검증: `.next` 삭제 후 `npx tsc --noEmit`와 `npx next build` 모두 통과.

---

## ⚠️ 먼저 확인이 필요한 사항 (실제 동작에 영향)

### 1. `verify_employee_pin`을 로그인 없이 호출할 수 있는지 확인되지 않았습니다 (가장 중요)
- 기존 코드 `app/api/pii-reveal/route.ts:157`에 다음 주석이 있습니다: "verify_employee_pin은 auth.uid()가 있어야 동작". 그래서 그 라우트는 로그인 세션 클라이언트로 이 함수를 호출합니다.
- 직원 확인 페이지는 로그인이 없으므로, 이번 코드는 **service_role 클라이언트**로 `verify_employee_pin(p_employee_id, p_pin)`을 호출합니다(`lib/leave/promoServer.ts`의 `verifyPinWithLock`).
- 함수가 `auth.uid()`를 요구하면 PIN 확인과 사용계획 제출이 항상 오류 또는 실패로 끝납니다. 이때 화면에는 "PIN 확인 중 오류가 발생했습니다"가 표시됩니다.
- 함수 정의는 지시에 따라 조회하지 않았습니다. 아래 쿼리 결과를 보고 대응 방식을 정해야 합니다.
  ```sql
  select p.oid::regprocedure, p.prosecdef as security_definer, p.proacl, pg_get_functiondef(p.oid)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'verify_employee_pin';
  ```
- 결과에 따른 대응:
  - `auth.uid()` 조건이 없고 service_role에 EXECUTE 권한이 있으면 **현재 코드 그대로 동작합니다.**
  - 그렇지 않으면 service_role 전용 PIN 확인 함수를 새로 만드는 SQL이 필요합니다. 기존 함수의 PIN 비교 방식(해시 등)을 보고 작성해야 하므로, 위 결과를 받은 뒤 초안을 만들겠습니다.

### 2. `/leave-notice` 화면 상단에 ERP 메뉴(TopNav)가 표시됩니다
- `components/TopNavWrapper.tsx`의 `HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password"]`에 `/leave-notice`가 없습니다. 그래서 로그인하지 않은 직원에게도 상단 메뉴가 보입니다. 메뉴를 누르면 로그인 화면으로 이동합니다.
- 이 파일은 수정 허용 범위 밖이라 바꾸지 않았습니다.
- 고치려면 다음 한 줄만 바꾸면 됩니다(승인 필요):
  - 찾을 코드: `const HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password"];`
  - 바꿀 코드: `const HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password", "/leave-notice"];`

### 3. Vercel에 환경변수를 추가해야 합니다
- `LEAVE_PROMO_CONTACT_NAME`, `LEAVE_PROMO_CONTACT_PHONE`: 비어 있으면 본문에서 해당 줄이 빠집니다.
- 기존 변수를 다시 사용: `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `NEXT_PUBLIC_SITE_URL`(확인 링크 도메인. 없으면 발송 API가 500 반환), `NEXT_PUBLIC_GOOGLE_CALENDAR_API_KEY`(공휴일).

---

## A. DB 변경 SQL 초안 (실행하지 않음)

파일: **`supabase/migrations_draft/leave_promotion_step3.sql`**. `leave_promotion_notices.sql`이 먼저 적용되어 있어야 합니다.

| 항목 | 내용 |
|---|---|
| notices 컬럼 추가 | `mode`(legal/test, 기본 legal), `received_at`, `received_via`(pin_confirm/paper), `paper_delivered_at`, `paper_delivered_by`, `paper_note`, `parent_notice_id`(자기 테이블 FK) + 인덱스 |
| `leave_promotion_replies` 신설 | 지시서 정의 그대로. `(notice_id, submitted_at desc)` 인덱스 |
| **`leave_notice_pin_attempts` 신설 (지시서에 없음, 추가)** | PIN 연속 실패 차단에 필요한 시도 기록입니다(아래 B-4). 컬럼: notice_id, employee_id, action(confirm/reply), result(OK/WRONG_PIN/NOT_SET/LOCKED/ERROR), ip, user_agent, created_at |
| 권한 | 세 테이블 모두 `revoke all from anon, authenticated, service_role` 후 다시 부여합니다. authenticated는 SELECT만(ADMIN 전용 RLS, `user_roles` exists 패턴). service_role은 notices에 SELECT·INSERT·UPDATE, replies·attempts에 SELECT·INSERT. DELETE는 아무 역할에도 주지 않습니다 |
| 1단계 정책 정리 | `leave_promotion_notices_admin_insert`·`_admin_update` 정책을 삭제하고 authenticated의 INSERT·UPDATE 권한을 회수합니다. `_admin_select` 정책은 유지합니다 |

`reply_deadline`은 컬럼 변경 없이, 발송 시에는 비워 두고 도달이 확정될 때 서버가 채웁니다.

## B. 서버 API (새 파일, 모든 쓰기는 service_role)

| 경로 | 인증 | 동작 |
|---|---|---|
| `POST /api/leave-promotion/send` | requireAdmin | 아래 B-1 참고 |
| `POST /api/leave-promotion/paper` | requireAdmin | 종이 교부 등록. `delivered_at`은 `YYYY-MM-DDTHH:mm`(KST)으로 받아 `+09:00`으로 변환합니다. 미래 시각과 통보 작성 하루 전보다 이른 시각은 거부합니다. 교부 기록은 **한 번만** 등록되고 이미 있으면 409를 반환합니다. `received_at`이 비어 있을 때만 도달 시각을 교부 일시로 정하고 회신 기한을 계산합니다 |
| `POST /api/leave-promotion/admin-reply` | requireAdmin | 대리 등록. 1차 통보이면서 도달된 건만 받습니다. C-3과 같은 검증 후 `submitted_via='admin_entry'`로 추가합니다. note 앞에 `[대리등록: 관리자 이메일]`을 붙입니다 |
| `GET /api/leave-notice/[token]` | 토큰 | 반환: 통보 본문·제목, 직원 이름, 도달 여부·시각·방법, 수령 확인 시각, 회신 기한, 현재 잔여(본인), 가장 최근 계획. 반환하지 않음: 이메일 주소, 다른 직원 정보, 급여. **조회만으로는 어떤 확인 처리도 하지 않습니다.** `Cache-Control: no-store` |
| `POST /api/leave-notice/[token]/confirm` | 토큰 + PIN | `employee_id`는 토큰의 통보 행에서 가져옵니다. PIN 검증(차단 포함)에 성공하면 `confirmed_at IS NULL` 조건부 update로 confirmed_at·ip·user_agent를 저장합니다. 이미 확인한 건은 다시 기록하지 않고 기존 확인 시각을 반환합니다. `received_at`이 비어 있으면 confirmed_at으로 도달을 확정하고 회신 기한을 계산합니다 |
| `POST /api/leave-notice/[token]/reply` | 토큰 + PIN 재확인 | 1차 통보이고 수령 확인(`confirmed_at`)이 끝난 건만 받습니다. 계획 검증을 **PIN 확인보다 먼저** 해서, 입력 형식 오류로 PIN 시도 횟수가 쌓이지 않게 했습니다. `submitted_via='link'`로 추가합니다 |

### B-1. 발송 API 세부
- **legal 모드 서버 검증:** 하나라도 실패하면 400이고, 실패 사유를 모두 반환합니다.
  - 오늘(KST)이 `{연도}-07-01 ~ 07-10` 안
  - `isEmployed(resign_date)` 재직
  - `leave_exempt=false`
  - email 있음
  - 서버에서 다시 계산한 잔여일 > 0
- **legal 재발송 처리:** 같은 직원·연도의 legal 1차 통보가 이미 있으면 재발송으로 보고 **최초 통보(`parent_notice_id`)에 자동으로 연결해 새 행을 추가**합니다. 이미 도달된 통보가 있으면 거부합니다.
- **test 모드:** 기간 제한이 없습니다. `test_email`로만 발송하고, 직원 이메일은 쓰지 않습니다. 제목 앞에 `[테스트]`가 붙습니다.
- **처리 순서:** pending 행 insert → Resend 발송 → sent(`sent_at`, message id) 또는 failed(`send_error`)로 update.
  - Resend 호출은 `send-payroll-email`과 같은 fetch 방식입니다. 기존 파일은 수정하지 않았습니다.
  - 일반 텍스트와 HTML을 함께 보냅니다. HTML은 같은 텍스트를 변환하고, 링크는 버튼으로 바꿉니다.
- `sent_by`: `user_roles.email`(없으면 user id).

### B-2. 시각 기록 방식
- `created_at`, `submitted_at`: DB 기본값으로 채웁니다(코드에서 입력하지 않음).
- `sent_at`, `confirmed_at`: PostgREST update로는 DB의 `now()`를 호출할 수 없어서 **서버의 `new Date().toISOString()`**(UTC)을 저장합니다. 브라우저 시각이 아닙니다.

### B-3. 회신 기한 계산 (`lib/leave/replyDeadline.ts`, `promoServer.deadlineForReceived`)
- 도달 시각의 KST 날짜 다음 날을 1일째로 셉니다(초일 불산입). 10일째가 기한이고, 토·일·공휴일이면 다음 평일로 미룹니다.
- **공휴일 반영 방식:** 기존 `app/leave/page.tsx:171-225`와 같은 출처를 씁니다. Google 공휴일 캘린더(`NEXT_PUBLIC_GOOGLE_CALENDAR_API_KEY`)와 수동 대체공휴일 목록입니다(목록과 필터는 원본 줄번호를 주석으로 남기고 복사).
  - 회사 휴일인 "창립기념일"(1/2)은 법정 기한 계산에서 제외했습니다.
  - Google 조회가 실패하면 `date-holidays`("KR", 기존 `app/calendar/calendar-client.tsx`에서 쓰는 패키지)의 public 공휴일로 대체합니다.
  - **주의:** `date-holidays`의 KR 데이터에는 설·추석 연휴 앞뒤 날짜와 대체공휴일이 없습니다(2026년 확인 결과 12개뿐). 수동 목록에는 2026년 대체공휴일 4건과 2027-02-09만 있습니다.
  - **주의:** 이 API 키는 브라우저용(`NEXT_PUBLIC_`)이라 HTTP 리퍼러 제한이 걸려 있을 수 있습니다. 그러면 서버 호출이 거부되어 항상 대체 데이터가 쓰입니다. 종이 교부 API 응답의 `holiday_source`로 어느 쪽이 쓰였는지 확인할 수 있습니다.
  - 기존 목록에 있는 "제헌절"은 손대지 않고 그대로 복사했습니다.
- 도달 전에는 계산하지 않고, 메일 본문에도 고정 날짜를 쓰지 않습니다.

### B-4. PIN 연속 실패 차단
- 기존 `app/api/pii-reveal/route.ts`의 방식을 새 코드로 그대로 구현했습니다. **직원 기준으로 최근 10분 안, 마지막 성공(OK) 이후 실패가 5회 이상이면 429로 차단**합니다.
- 기록 테이블은 `leave_notice_pin_attempts`입니다(SQL 초안에 추가).
- pii-reveal에는 5회 실패 시 `bonusmate@naver.com`으로 경고 메일을 보내는 기능이 있지만, **이번 구현에는 넣지 않았습니다.** 받는 주소를 정해 주시면 추가하겠습니다.

## C. 계산 규칙 (새 파일)
- `lib/leave/replyDeadline.ts`: 회신 기한 계산(순수 함수).
- `lib/leave/planValidation.ts`: `parsePlan`, `validatePlan`, `sumPlanDays`.
  - 날짜가 오늘(KST)보다 이르면 거부합니다. **"오늘 이후"는 오늘을 포함하는 것으로 해석했습니다.**
  - `{연도}-12-31`을 넘으면 거부합니다.
  - 토·일은 거부합니다. **공휴일은 지시서에 없어서 막지 않았습니다.**
  - 기존 leave_requests 날짜와 겹치면 거부합니다. 매핑 방식은 computeUsedMap과 같습니다(employee_id를 쓰고, null이면 user_id).
  - 계획 안에서 같은 날짜가 두 번 나오면 거부합니다.
  - 합계가 현재 잔여일 이하인지 확인합니다. 일부 일수만 제출해도 됩니다.
  - 한 번에 최대 60건까지 받습니다.
- `lib/leave/promoServer.ts`: 서버 전용 공용 함수(service client, 잔여일 계산, 기존 휴가 날짜 조회, 공휴일, PIN 차단, Resend 호출, 도달 확정).

## D. 메일 문구 (`lib/leave/promotionTemplate.ts`)
- 1차 본문은 지시서 문구 그대로이고 `{…}` 자리만 치환합니다. 담당자·연락처는 값이 비어 있으면 그 줄을 생략합니다.
- 링크는 `NEXT_PUBLIC_SITE_URL + /leave-notice/{confirm_token}`입니다.
- 2차 템플릿에서 지시한 두 문장을 삭제했습니다. 나머지 2차 문구는 4단계에서 다시 작성할 예정입니다.
- 관리자 화면 미리보기는 브라우저에서 만들기 때문에 링크(`{{CONFIRM_URL}}`)와 담당자·연락처 줄이 빠집니다. 화면에 그렇게 안내했습니다.

## E. 화면

### E-1. 직원 확인 페이지 `/leave-notice/[token]` (새 파일)
- 로그인 없이 열리고, 검색엔진 수집을 막고(`noindex`), 리퍼러를 보내지 않습니다(`referrer: no-referrer`).
- 표시 내용: 테스트 통보 배너(mode=test일 때), 현황(도달·회신 기한·현재 잔여), 통보 원문 전체, 🖨️ 인쇄 버튼(인쇄할 때 버튼과 입력란은 숨김).
- **[통보 내용 수령 확인]:** PIN을 입력해 확인합니다. 버튼 옆에 지시하신 안내 문구를 표시합니다. 링크를 열기만 해서는 확인되지 않습니다.
- **[연차 사용계획 제출]:** 수령 확인 후에만 활성화됩니다.
  - 달력에서 날짜를 누를 때마다 종일 → 오전 → 오후 → 해제 순으로 바뀝니다.
  - 고를 수 있는 범위는 오늘이 속한 달부터 해당 연도 12월까지입니다.
  - 합계와 잔여일을 표시하고, 메모를 남길 수 있으며, PIN을 다시 확인한 뒤 제출합니다.
  - 회신 기한이 지나도 제출할 수 있습니다. 경고를 표시하고 제출 시각이 기록됩니다.
- 이미 제출한 가장 최근 계획을 표시합니다(본인 제출인지 회사 대리 등록인지 포함).
- 토큰 형식이 틀리거나 해당 통보가 없으면 404를 반환합니다.

### E-2. `proxy.ts`
- `isPublic`에 `/leave-notice/` 한 줄을 추가했습니다.
- `/api/leave-notice`는 기존 `pathname.startsWith("/api/")` 규칙으로 이미 공개되어 있어 추가하지 않았습니다. 관리자 API는 각 route에서 `requireAdmin()`으로 보호합니다.

### E-3. 관리자 탭 (`LeavePromotionTab.tsx`)
- **표(legal만 집계):** 이름 / 부여 / 사용 / 잔여 / 이메일 / 1차 발송 / 1차 확인 / **도달(확인·종이·미도달)** / **도달일** / **회신 기한** / **제출 계획** / **미지정(잔여 − 제출 계획)** / 2차 발송·확인 / 작업.
- **작업 버튼:**
  - [1차 발송]: 아직 통보가 없을 때. 법정 기간 밖, 잔여 0일, 이메일 없음이면 비활성화하고 사유를 표시합니다.
  - [재발송]: 통보는 있지만 미도달일 때. 비활성 조건은 [1차 발송]과 같습니다.
  - [종이 교부 등록]: 미도달 건. 수령 서명란이 있는 통보서 인쇄 기능을 포함합니다.
  - [대리 등록]: 도달된 건.
  - [테스트 발송]: 받을 이메일을 입력하고, 기본값은 로그인한 관리자 이메일입니다.
  - [1차·2차 미리보기].
- **발송 확인:** legal 발송 전에 미리보기와 확인 체크박스를 거치게 했습니다. 실패하면 화면 상단에 오류를 띄우고, 표에 "최근 발송 실패"를 표시합니다(마우스를 올리면 오류 내용).
- **🧪 테스트 기록 접힘 목록:** 직원을 골라 테스트 발송할 수 있고(leave_exempt 직원 포함), 테스트 건에도 종이 교부 등록·대리 등록·본문 인쇄를 쓸 수 있습니다.
- **테스트 발송에서 고른 직원의 PIN으로 확인하게 됩니다.** 실제 테스트에서는 관리자 본인의 직원 레코드를 고르면 됩니다.
- 조회는 브라우저 클라이언트로 하고, notices와 replies는 authenticated SELECT(ADMIN RLS)를 씁니다. 쓰기는 모두 서버 API를 거칩니다.

## 지시서에서 해석하거나 정한 부분 (검토 요청)
1. **종이 교부 시 도달 시각:** A-1에는 "PIN 확인 시각 또는 종이 교부 시각 중 빠른 것"으로, B-2에는 "received_at이 비어 있으면"으로 되어 있어 서로 다릅니다. **B-2를 따랐습니다.** 이미 PIN 확인으로 도달된 뒤에 더 이른 종이 교부 시각이 등록되어도 received_at과 회신 기한은 바뀌지 않습니다. 직원이 이미 본 기한이 앞당겨지는 일을 막기 위해서입니다.
2. **계획을 여러 번 제출한 경우:** 행은 추가만 하고, **가장 최근 제출이 현재 계획**입니다. 미지정 일수도 최근 계획으로 계산합니다.
3. **링크 제출 조건:** 직원이 링크로 제출하려면 `confirmed_at`(PIN 수령 확인)이 있어야 합니다. 종이로 도달한 직원도 페이지에서 PIN으로 한 번 확인한 뒤 제출합니다. 관리자 대리 등록은 `received_at`만 있으면 됩니다.
4. **PIN 길이:** 기존 PinModal은 4자리이지만, 서버는 pii-reveal처럼 "비어 있지 않고 20자 이하"만 확인합니다. 입력란은 숫자 최대 8자리입니다.
5. **잔여일 계산 시점:** 잔여일은 매번 `lib/leave/calcRemaining.ts`로 서버에서 다시 계산합니다. 발송 시점 값은 `remaining_days`에 스냅샷으로 남습니다.

## F. 검증

### F-1. 빌드
- 진행 전 확인: dev 서버는 실행 중이 아니었고, `.next`를 삭제한 뒤 진행했습니다.
- `npx tsc --noEmit`: **통과** (exit 0)
- `npx next build`: **통과** (exit 0). 새 라우트가 모두 생성되었습니다.
  - `/leave-notice/[token]`
  - `/api/leave-notice/[token]`, `/confirm`, `/reply`
  - `/api/leave-promotion/send`, `/paper`, `/admin-reply`
- DB 없이 순수 함수만 jiti로 실행해 확인한 결과:
  - 도달 07-01(수): +10일인 07-11이 토요일이라 **07-13(월)**
  - 도달 07-03(금): +10일인 07-13(월)이 그대로 기한
  - 도달 08-05: +10일인 08-15(토, 광복절)부터 16일(일), 17일(대체공휴일)을 건너뛰어 **08-18**
  - UTC 2026-07-01T16:30Z는 KST로 07-02 01:30이므로, 07-02 기준 +10일인 07-12(일)에서 **07-13**
  - 계획 검증: 지난 날짜, 같은 날짜 중복, 토요일, 기존 휴가와 중복, 연도 넘김, 합계 초과가 각각 잡혔고, 정상 입력은 오류 0건
  - 형식 오류(존재하지 않는 2/30, 빈 배열, 배열 아님)는 모두 null
  - 담당자 이름이 비어 있으면 "담당자:" 줄이 빠지고 연락처 줄만 표시됨

### F-2. 파일 목록

**새 파일**
- `lib/leave/replyDeadline.ts`
- `lib/leave/planValidation.ts`
- `lib/leave/promoServer.ts`
- `app/api/leave-promotion/send/route.ts`
- `app/api/leave-promotion/paper/route.ts`
- `app/api/leave-promotion/admin-reply/route.ts`
- `app/api/leave-notice/[token]/route.ts`
- `app/api/leave-notice/[token]/confirm/route.ts`
- `app/api/leave-notice/[token]/reply/route.ts`
- `app/leave-notice/[token]/page.tsx`
- `app/leave-notice/[token]/LeaveNoticeClient.tsx`
- `supabase/migrations_draft/leave_promotion_step3.sql`
- `report_leave_promotion_step3.md` (이 보고서)

**수정한 기존 파일 (허용 범위 3개)**
```
 app/admin/hr/LeavePromotionTab.tsx | 703 ++++++++++++++++++++++++++++++++-----
 lib/leave/promotionTemplate.ts     |  53 ++-
 proxy.ts                           |   1 +
 3 files changed, 655 insertions(+), 102 deletions(-)
```

### F-3. 기존 파일 줄 단위 영향 분석

**`proxy.ts`** (str_replace 1건, 1줄 추가)

| 줄 | 변경 | 영향 |
|---|---|---|
| 38 | `pathname.startsWith("/leave-notice/") \|\|` 추가 | `/leave-notice/…`만 로그인·역할 검사 없이 통과합니다. 기존 공개 경로와 순서는 그대로이고, 나머지 경로의 판정에는 영향이 없습니다. 끝에 `/`가 붙어 있어 `/leave-noticeXXX` 같은 경로는 공개되지 않습니다 |

**`lib/leave/promotionTemplate.ts`** (str_replace 3건)

| 위치 | 변경 | 영향 |
|---|---|---|
| 1~21 | 머리 주석 수정, `COMPANY_NAME`·`PromotionContact`·`contactLines()` 추가 | 새로 추가한 것뿐이며, 기존 export(`CONFIRM_URL_PLACEHOLDER`, `addDaysYMD`)는 그대로입니다 |
| 42~82 | `buildStage1Email`의 인자와 본문 교체 | `replyDeadline` 인자를 없애고 `baseDate`·`grantedDays`·`usedDays`·`confirmUrl?`·`contact?`를 추가했습니다. 이 함수를 쓰는 곳은 `LeavePromotionTab.tsx`와 send API뿐이고 둘 다 함께 고쳤습니다(tsc 통과) |
| 96~98 | 2차 본문에서 두 문장과 빈 줄 1개 삭제 | 2차 미리보기 문구만 바뀝니다. 2차 발송 기능은 아직 없습니다 |

**`app/admin/hr/LeavePromotionTab.tsx`**
- 2단계 조회 전용 화면을 3단계 기능에 맞춰 다시 작성하면서 거의 모든 줄이 바뀌었습니다. 작은 str_replace로 나눌 수 없어서 **파일 전체를 교체했고, 그 뒤 str_replace 1건을 추가로 적용했습니다.** 실질적으로는 전체 교체입니다.
- 2단계와 동작이 같은 부분:
  - 대상 직원 선정과 부여·사용·잔여 계산
  - 연도 선택과 법정 시기 안내
  - 1차·2차 미리보기
  - 통보 테이블 조회가 실패해도 표는 표시하고 안내 문구를 띄우는 처리
- 바뀐 부분:
  - 표 컬럼 추가(도달, 도달일, 회신 기한, 제출 계획, 미지정)
  - 작업 버튼과 모달 4종(미리보기, 발송, 종이 교부, 대리 등록)
  - legal과 test 분리, 테스트 기록 접힘 목록
  - 새로고침 버튼과 결과 알림
- 이 파일을 쓰는 곳은 `hr-client.tsx`의 `<LeavePromotionTab />` 한 곳이고, default export 이름과 props(없음)는 바뀌지 않았습니다.
- 전체 diff는 맨 아래 부록에 있습니다.

### F-4. SQL 초안 경로
- `supabase/migrations_draft/leave_promotion_notices.sql` (1단계, 먼저 적용)
- `supabase/migrations_draft/leave_promotion_step3.sql` (3단계)

### F-5. 테스트 절차 (DB 적용 후, 이번에는 실행하지 않음)

**사전 준비**
1. "먼저 확인이 필요한 사항" 1번 쿼리로 `verify_employee_pin`이 service_role로 동작하는지 확인합니다. 동작하지 않으면 대체 함수를 먼저 적용합니다.
2. SQL Editor에서 1단계와 3단계 SQL을 차례로 실행합니다. 이어서 아래 "적용 후 확인 쿼리"를 실행하고, Advisors → Security에서 Errors가 0건인지 확인합니다.
3. Vercel(또는 `.env.local`)에 `LEAVE_PROMO_CONTACT_NAME`·`_PHONE`을 설정하고 배포 또는 로컬 실행합니다.

**테스트 순서**
4. **테스트 발송:** 인사/급여 → 📨 연차촉진 → 🧪 테스트 기록 펼치기 → [+ 직원 선택해 테스트 발송]을 누릅니다. 본인 직원 레코드(PIN을 아는 직원)를 고르고, 받을 이메일에 관리자 메일을 넣어 발송합니다.
   - 기대 결과: 상단에 "테스트 메일을 … 로 발송했습니다"가 뜨고, 목록에 상태 `sent`와 발송 시각이 표시됩니다.
   - 실패하면 상태 `failed`와 오류 내용(마우스 오버)이 표시됩니다.
5. **메일 수신:** 제목이 `[테스트] [연차 사용시기 지정 촉구] …`인지 확인합니다. 본문에 부여·사용·미사용·산정 기준일이 있고, 고정된 회신 날짜가 없으며, 버튼 링크와 담당자·연락처가 들어 있는지 봅니다.
6. **링크 열기:** 로그인하지 않은 브라우저(시크릿 창)에서 엽니다. "🧪 테스트 통보" 배너, 원문, 인쇄 버튼이 보여야 하고, "도달: 아직 수령 확인 전", "회신 기한: 수령 확인 후 계산됩니다"로 표시되어야 합니다.
   - **링크를 열기만 했을 때 DB의 confirmed_at·received_at이 비어 있는지** 아래 확인 쿼리로 봅니다.
7. **PIN 확인:**
   - 틀린 PIN을 넣으면 "남은 시도 n회"가 표시되는지 봅니다(5회 실패 시 10분 차단).
   - 맞는 PIN을 넣으면 "수령 확인되었습니다"가 뜨고, 도달·회신 기한이 표시되어야 합니다.
   - 다시 확인을 시도하면 "이미 … 수령 확인"이 뜨고 시각이 바뀌지 않아야 합니다.
8. **회신 기한:** 확인한 날짜(KST) +10일이고, 토·일·공휴일이면 그다음 평일인지 확인합니다.
9. **계획 제출:** 오늘 이후 평일 1~2일(종일·반차)을 고르고 PIN을 다시 입력해 제출합니다. "제출한 사용계획"에 반영되어야 합니다.
   - 토·일 선택 불가, 잔여일 초과, 기존 휴가 날짜는 오류 메시지가 나와야 합니다.
10. **관리자 탭 반영:** [새로고침] 후 테스트 목록에서 확인·도달 시각, 회신 기한, 계획 일수를 확인합니다. **법정 표 집계에는 반영되지 않아야 합니다.**
11. **종이 교부 등록:** 테스트 발송을 1건 더 하고, PIN 확인 전에 그 행에서 [종이 교부 등록]을 누릅니다. 인쇄 미리보기를 확인한 뒤 교부 일시와 교부자를 입력합니다.
    - 기대 결과: 도달 "종이"와 회신 기한이 표시됩니다.
    - 같은 행을 다시 등록하면 409("이미 종이 교부가 등록된 통보")가 나와야 합니다.
    - 이어서 링크로 PIN 확인을 하면 confirmed_at만 기록되고, received_at과 기한은 그대로여야 합니다.
12. **대리 등록:** 도달된 테스트 행에서 [대리 등록]으로 계획을 입력합니다. 계획 일수가 반영되고, 직원 페이지에 "회사 대리 등록"으로 보이는지 확인합니다.

**테스트 행 처리 방법**
- 세 테이블 모두 DELETE 권한이 없습니다(증빙 보존). 테스트 행은 `mode='test'`로 구분되어 법정 집계, 발송 가능 여부 판단, 재발송 연결에 쓰이지 않으므로 **그대로 두는 것을 권합니다.**
- 꼭 지워야 하면 승인 후 SQL Editor(postgres 권한)에서 FK 순서대로 지웁니다.
  ```sql
  -- 지우기 전에 대상 확인
  select id, employee_id, email_to, sent_at from public.leave_promotion_notices where mode = 'test';
  -- 승인 후에만 실행
  -- delete from public.leave_notice_pin_attempts where notice_id in (select id from public.leave_promotion_notices where mode = 'test');
  -- delete from public.leave_promotion_replies   where notice_id in (select id from public.leave_promotion_notices where mode = 'test');
  -- delete from public.leave_promotion_notices   where mode = 'test';
  ```

### 적용 후 확인 쿼리 (KST 기준)
```sql
-- 통보 상태
select n.id, e.name, n.mode, n.send_status,
       n.sent_at      at time zone 'Asia/Seoul' as sent_kst,
       n.confirmed_at at time zone 'Asia/Seoul' as confirmed_kst,
       n.received_at  at time zone 'Asia/Seoul' as received_kst,
       n.received_via, n.reply_deadline, n.paper_delivered_at at time zone 'Asia/Seoul' as paper_kst,
       n.parent_notice_id, n.created_at at time zone 'Asia/Seoul' as created_kst
from public.leave_promotion_notices n join public.employees e on e.id = n.employee_id
order by n.created_at desc;

-- 계획
select r.notice_id, r.plan, r.plan_days, r.submitted_via, r.note, r.submitted_at at time zone 'Asia/Seoul' as submitted_kst
from public.leave_promotion_replies r order by r.submitted_at desc;

-- PIN 시도
select employee_id, action, result, ip, created_at at time zone 'Asia/Seoul' as at_kst
from public.leave_notice_pin_attempts order by created_at desc limit 50;

-- 권한: DELETE/TRUNCATE·anon 없음 확인
select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('leave_promotion_notices', 'leave_promotion_replies', 'leave_notice_pin_attempts')
order by table_name, grantee, privilege_type;

-- 정책
select tablename, policyname, cmd, roles from pg_policies
where schemaname = 'public'
  and tablename in ('leave_promotion_notices', 'leave_promotion_replies', 'leave_notice_pin_attempts');
```
- **anon 직접 조회 차단 확인:** 브라우저 콘솔 등에서 anon 키로 `leave_promotion_notices`를 select했을 때 권한 오류(42501)가 나야 합니다.

---

## 부록: 기존 파일 diff 전체

### proxy.ts, lib/leave/promotionTemplate.ts

```diff
diff --git a/lib/leave/promotionTemplate.ts b/lib/leave/promotionTemplate.ts
index 3c5bc29..89a48ee 100644
--- a/lib/leave/promotionTemplate.ts
+++ b/lib/leave/promotionTemplate.ts
@@ -1,9 +1,24 @@
 // lib/leave/promotionTemplate.ts
 // 연차 사용촉진(근로기준법 제61조) 통보 메일 제목·본문 템플릿.
-// 확인 링크는 {{CONFIRM_URL}} 플레이스홀더로만 둔다 (3단계 발송 시 실제 URL로 치환).
+// 확인 링크: 발송 시 서버에서 NEXT_PUBLIC_SITE_URL + /leave-notice/{confirm_token} 을 넘긴다.
+// 미리보기 등 링크가 없을 때는 {{CONFIRM_URL}} 플레이스홀더로 표시된다.
 
 export const CONFIRM_URL_PLACEHOLDER = '{{CONFIRM_URL}}'
 
+// 발신 정보 — 담당자·연락처는 서버 환경변수 LEAVE_PROMO_CONTACT_NAME / LEAVE_PROMO_CONTACT_PHONE 에서 넘긴다.
+export const COMPANY_NAME = '주식회사 보누스메이트'
+
+export type PromotionContact = { name?: string | null; phone?: string | null }
+
+function contactLines(contact?: PromotionContact): string[] {
+  const lines = [COMPANY_NAME]
+  const n = contact?.name?.trim()
+  const p = contact?.phone?.trim()
+  if (n) lines.push(`담당자: ${n}`)
+  if (p) lines.push(`연락처: ${p}`)
+  return lines
+}
+
 // YYYY-MM-DD 문자열에 n일을 더한 YYYY-MM-DD 반환 (달력 날짜 계산만, 시간대 영향 없음)
 export function addDaysYMD(ymd: string, n: number): string {
   const [y, m, d] = ymd.split('-').map(Number)
@@ -24,29 +39,44 @@ function fmtDateWithWeekday(ymd: string): string {
 
 export type PromotionEmail = { subject: string; body: string }
 
+// 1차: 사용시기 지정 촉구 (근로기준법 제61조 제1항 제1호)
+// 회신 기한은 도달(수령) 시점부터 계산하므로 본문에 고정 날짜를 쓰지 않는다.
 export function buildStage1Email(p: {
   name: string
   year: number
+  baseDate: string       // 산정 기준일 = 발송일 (YYYY-MM-DD, KST)
+  grantedDays: number
+  usedDays: number
   remainingDays: number
-  replyDeadline: string // YYYY-MM-DD (KST)
+  confirmUrl?: string    // 없으면 {{CONFIRM_URL}}
+  contact?: PromotionContact
 }): PromotionEmail {
   const n = fmtDays(p.remainingDays)
   const subject = `[연차 사용시기 지정 촉구] ${p.name}님 ${p.year}년 잔여 연차 ${n}일`
   const body = [
     `${p.name}님, 안녕하세요.`,
     ``,
-    `근로기준법 제61조(연차 유급휴가의 사용 촉진)에 따라 미사용 연차의 사용 시기 지정을 요청드립니다.`,
+    `${COMPANY_NAME}는 근로기준법 제61조 제1항 제1호에 따라 미사용 연차유급휴가의 사용시기 지정을 아래와 같이 촉구합니다.`,
     ``,
-    `■ 대상 연도: ${p.year}년`,
-    `■ 잔여 연차: ${n}일`,
-    `■ 사용 기한: ${p.year}-12-31`,
+    `■ 연차유급휴가 현황`,
+    `- 대상 연도: ${p.year}년`,
+    `- 산정 기준일: ${p.baseDate}`,
+    `- 부여 연차: ${fmtDays(p.grantedDays)}일`,
+    `- 사용 연차: ${fmtDays(p.usedDays)}일`,
+    `- 미사용 연차: ${n}일`,
+    `- 사용 기한: ${p.year}년 12월 31일`,
     ``,
-    `본 메일 수신 후 10일 이내(${p.replyDeadline})에 사용 시기를 정하여 회사에 통보해 주시기 바랍니다. 통보하지 않으면 회사가 사용일을 지정하여 통보하며, 지정일에 사용하지 않은 연차는 근로기준법 제61조에 따라 소멸하고 보상되지 않습니다.`,
+    `본 통보를 받은 날부터 10일 이내에 미사용 연차유급휴가의 사용시기를 정하여 회사에 통보해 주시기 바랍니다.`,
+    `기한 내에 사용시기를 통보하지 않은 연차유급휴가에 대해서는 근로기준법 제61조 제1항 제2호에 따라 회사가 사용시기를 정하여 서면으로 통보할 예정입니다.`,
+    `회사가 법정 사용촉진 절차를 적법하게 이행하고 연차 사용을 보장하였음에도 근로자가 휴가를 사용하지 않아 소멸한 경우에는 관계 법령에 따라 미사용 연차유급휴가에 대한 보상 의무가 면제될 수 있습니다.`,
     ``,
-    `아래 링크에서 본 통보 내용을 확인하고 사용 계획을 회신해 주시기 바랍니다.`,
-    `[확인했습니다] ${CONFIRM_URL_PLACEHOLDER}`,
+    `아래 링크에서 본 통보의 수령을 확인하고 연차 사용계획을 제출해 주시기 바랍니다.`,
+    `[통보 내용 확인 및 사용계획 제출] ${p.confirmUrl || CONFIRM_URL_PLACEHOLDER}`,
     ``,
-    `발신: 주식회사 보누스메이트`,
+    `수령 확인은 연차 사용계획 제출 또는 미사용 연차수당에 대한 권리 포기를 의미하지 않습니다.`,
+    `연차일수에 차이가 있거나 사용계획 제출에 어려움이 있는 경우 회사 담당자에게 문의해 주시기 바랍니다.`,
+    ``,
+    ...contactLines(p.contact),
   ].join('\n')
   return { subject, body }
 }
@@ -66,9 +96,6 @@ export function buildStage2Email(p: {
     `■ 지정 사용일 (${dates.length}일)`,
     ...dates.map((d) => `  - ${fmtDateWithWeekday(d)}`),
     ``,
-    `지정일에 출근하시더라도 회사는 근로를 제공받지 않으며, 해당 연차는 사용한 것으로 처리됩니다.`,
-    `지정일에 사용하지 않은 연차는 근로기준법 제61조에 따라 소멸하고 보상되지 않습니다.`,
-    ``,
     `아래 링크에서 본 통보 내용을 확인해 주시기 바랍니다.`,
     `[확인했습니다] ${CONFIRM_URL_PLACEHOLDER}`,
     ``,
diff --git a/proxy.ts b/proxy.ts
index 0497361..65a46be 100644
--- a/proxy.ts
+++ b/proxy.ts
@@ -35,6 +35,7 @@ export async function proxy(req: NextRequest) {
     pathname.startsWith("/reset-password") ||
     pathname.startsWith("/unauthorized") ||
     pathname.startsWith("/auth/") ||
+    pathname.startsWith("/leave-notice/") ||
     pathname.startsWith("/_next") ||
     pathname.startsWith("/api/") ||
     pathname.match(/\.(png|jpg|jpeg|gif|svg|ico|webp)$/) !== null ||
```

### app/admin/hr/LeavePromotionTab.tsx

```diff
diff --git a/app/admin/hr/LeavePromotionTab.tsx b/app/admin/hr/LeavePromotionTab.tsx
index e414647..fd2efe3 100644
--- a/app/admin/hr/LeavePromotionTab.tsx
+++ b/app/admin/hr/LeavePromotionTab.tsx
@@ -1,9 +1,11 @@
 'use client'
 
 // app/admin/hr/LeavePromotionTab.tsx
-// 연차 사용촉진(근로기준법 제61조) — 2단계: 조회·미리보기 전용 (DB 쓰기·메일 발송 없음)
+// 연차 사용촉진(근로기준법 제61조) — 관리자 탭
+// 조회: 브라우저 클라이언트(SELECT, ADMIN RLS). 쓰기: 모두 서버 API(/api/leave-promotion/*) 경유.
+// 표는 mode='legal' 만 집계하고, 테스트 기록은 아래 접힘 목록에 따로 표시한다.
 
-import { useEffect, useMemo, useState } from 'react'
+import { useCallback, useEffect, useMemo, useState } from 'react'
 import { createClient } from '@/lib/supabase/browser'
 import { todayKST, utcToKSTDate } from '@/lib/utils/date'
 import {
@@ -18,6 +20,7 @@ import {
   buildStage2Email,
   type PromotionEmail,
 } from '@/lib/leave/promotionTemplate'
+import { sumPlanDays, validatePlan, type PlanItem, type PlanUnit } from '@/lib/leave/planValidation'
 
 type EmployeeRow = {
   id: string
@@ -31,22 +34,45 @@ type EmployeeRow = {
 }
 
 type NoticeRow = {
+  id: string
   employee_id: string
   stage: number
+  mode: 'legal' | 'test'
   sent_at: string | null
-  confirmed_at: string | null
   send_status: string
+  send_error: string | null
+  confirmed_at: string | null
+  received_at: string | null
+  received_via: 'pin_confirm' | 'paper' | null
+  reply_deadline: string | null
+  paper_delivered_at: string | null
+  parent_notice_id: string | null
+  email_to: string
+  email_subject: string
+  email_body: string
+  created_at: string | null
 }
 
-type TargetRow = {
+type ReplyRow = {
   id: string
-  name: string
-  hasEmail: boolean
+  notice_id: string
+  employee_id: string
+  plan_days: number
+  submitted_at: string | null
+  submitted_via: 'link' | 'admin_entry' | null
+}
+
+type TargetRow = {
+  emp: EmployeeRow
   granted: number
   used: number
   remaining: number
+  notices: NoticeRow[]          // legal 1차, 최신순
+  latest: NoticeRow | null
+  received: NoticeRow | null    // 도달된 통보(가장 이른 도달)
   stage1Sent: string | null
   stage1Confirmed: string | null
+  planDays: number | null
   stage2Sent: string | null
   stage2Confirmed: string | null
 }
@@ -64,19 +90,71 @@ function fmtDays(n: number): string {
   return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)))
 }
 
+function nowKSTLocalInput(): string {
+  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16).replace(' ', 'T')
+}
+
+function kstDateTime(iso: string | null): string {
+  if (!iso) return '-'
+  return new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16)
+}
+
+function reachLabel(n: NoticeRow | null): string {
+  if (!n?.received_at) return '미도달'
+  return n.received_via === 'paper' ? '종이' : '확인'
+}
+
+function escapeHtml(s: string) {
+  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
+}
+
+function openPrintWindow(n: NoticeRow) {
+  const w = window.open('', '_blank')
+  if (!w) return
+  w.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>${escapeHtml(n.email_subject)}</title>
+<style>body{font-family:'Malgun Gothic','맑은 고딕',sans-serif;padding:32px;line-height:1.7;font-size:14px}pre{white-space:pre-wrap;font-family:inherit}
+.sign{margin-top:48px}</style></head><body>
+<h3>${escapeHtml(n.email_subject)}</h3><pre>${escapeHtml(n.email_body)}</pre>
+<div class="sign">위 통보서를 수령하였습니다.<br><br>수령일: ________________ &nbsp;&nbsp; 성명: ________________ (서명)</div>
+</body></html>`)
+  w.document.close()
+  w.focus()
+  w.print()
+}
+
+type SendModal = { kind: 'legal'; row: TargetRow } | { kind: 'test'; employeeId: string }
+type PaperModal = { notice: NoticeRow; employeeName: string }
+type ReplyModal = { notice: NoticeRow; employeeName: string; remaining: number }
+
 export default function LeavePromotionTab() {
   const supabase = useMemo(() => createClient(), [])
   const today = todayKST()
   const thisYear = Number(today.slice(0, 4))
 
   const [year, setYear] = useState<number>(thisYear)
+  const [employees, setEmployees] = useState<EmployeeRow[]>([])
   const [rows, setRows] = useState<TargetRow[]>([])
+  const [testNotices, setTestNotices] = useState<NoticeRow[]>([])
+  const [repliesByNotice, setRepliesByNotice] = useState<Record<string, ReplyRow>>({})
   const [loading, setLoading] = useState(true)
   const [error, setError] = useState('')
   const [noticeError, setNoticeError] = useState('')
+  const [adminEmail, setAdminEmail] = useState('')
+  const [reloadKey, setReloadKey] = useState(0)
+  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null)
+  const [showTests, setShowTests] = useState(false)
+
   const [preview, setPreview] = useState<(PromotionEmail & { title: string }) | null>(null)
+  const [sendModal, setSendModal] = useState<SendModal | null>(null)
+  const [paperModal, setPaperModal] = useState<PaperModal | null>(null)
+  const [replyModal, setReplyModal] = useState<ReplyModal | null>(null)
 
   const years = [thisYear + 1, thisYear, thisYear - 1]
+  const reload = useCallback(() => setReloadKey((k) => k + 1), [])
+
+  useEffect(() => {
+    supabase.auth.getUser().then(({ data }) => setAdminEmail(data?.user?.email ?? ''))
+  }, [supabase])
 
   useEffect(() => {
     let active = true
@@ -88,7 +166,7 @@ export default function LeavePromotionTab() {
         .select('id, name, email, hire_date, resign_date, leave_exempt, leave_career_start_year, auth_user_id')
         .order('name')
       if (empErr) { if (active) { setError(empErr.message); setLoading(false) } return }
-      const employees = (empData || []) as EmployeeRow[]
+      const emps = (empData || []) as EmployeeRow[]
 
       const { data: balData, error: balErr } = await supabase
         .from('leave_balance')
@@ -104,68 +182,108 @@ export default function LeavePromotionTab() {
         .gte('leave_date', `${year}-01-01`)
         .lte('leave_date', `${year}-12-31`)
       if (reqErr) { if (active) { setError(reqErr.message); setLoading(false) } return }
-      const usedMap = computeUsedMap(reqData || [], employees)
+      const usedMap = computeUsedMap(reqData || [], emps)
 
-      // 촉진 통보 기록 (테이블 미생성 등 오류 시 표는 그대로 표시하고 기록 칸만 "-")
+      // 촉진 통보 기록 (테이블 미생성 등 오류 시 표는 그대로, 기록 칸만 "-")
       const { data: noticeData, error: nErr } = await supabase
         .from('leave_promotion_notices')
-        .select('employee_id, stage, sent_at, confirmed_at, send_status')
+        .select('id, employee_id, stage, mode, sent_at, send_status, send_error, confirmed_at, received_at, received_via, reply_deadline, paper_delivered_at, parent_notice_id, email_to, email_subject, email_body, created_at')
         .eq('leave_year', year)
-        .order('sent_at', { ascending: false })
+        .order('created_at', { ascending: false })
       const notices = (nErr ? [] : (noticeData || [])) as NoticeRow[]
 
-      // 직원·단계별 가장 최근 발송 성공 건
-      const latest = (empId: string, stage: number) =>
-        notices.find((n) => n.employee_id === empId && n.stage === stage && n.send_status === 'sent' && n.sent_at) ?? null
+      let replyMap: Record<string, ReplyRow> = {}
+      let rErrMsg = ''
+      if (notices.length > 0) {
+        const { data: repData, error: rErr } = await supabase
+          .from('leave_promotion_replies')
+          .select('id, notice_id, employee_id, plan_days, submitted_at, submitted_via')
+          .in('notice_id', notices.map((n) => n.id))
+          .order('submitted_at', { ascending: false })
+        if (rErr) rErrMsg = rErr.message
+        // 통보별 가장 최근 제출
+        replyMap = {}
+        for (const r of (repData || []) as ReplyRow[]) if (!replyMap[r.notice_id]) replyMap[r.notice_id] = { ...r, plan_days: Number(r.plan_days) }
+      }
 
-      const list: TargetRow[] = employees
+      const legal = notices.filter((n) => n.mode === 'legal')
+      const list: TargetRow[] = emps
         .filter((e) => isEmployed(e.resign_date, today) && !e.leave_exempt)
         .map((e) => {
           const granted = grantedMap[e.id] ?? calcCompanyLeaveDays(e.hire_date, year, e.leave_career_start_year)
           const used = usedMap[e.id] ?? 0
-          const s1 = latest(e.id, 1)
-          const s2 = latest(e.id, 2)
+          const s1 = legal.filter((n) => n.employee_id === e.id && n.stage === 1)
+          const s2 = legal.filter((n) => n.employee_id === e.id && n.stage === 2)
+          const receivedList = s1.filter((n) => n.received_at).sort((a, b) => a.received_at!.localeCompare(b.received_at!))
+          const sentS1 = s1.find((n) => n.send_status === 'sent' && n.sent_at)
+          const confirmedS1 = s1.find((n) => n.confirmed_at)
+          const sentS2 = s2.find((n) => n.send_status === 'sent' && n.sent_at)
+          const confirmedS2 = s2.find((n) => n.confirmed_at)
+          // 이 직원의 1차 통보들에 대한 가장 최근 계획
+          const plans = s1.map((n) => replyMap[n.id]).filter(Boolean) as ReplyRow[]
+          plans.sort((a, b) => (b.submitted_at ?? '').localeCompare(a.submitted_at ?? ''))
           return {
-            id: e.id,
-            name: e.name,
-            hasEmail: !!e.email?.trim(),
+            emp: e,
             granted,
             used,
             remaining: computeRemaining(granted, used),
-            stage1Sent: s1?.sent_at ? utcToKSTDate(s1.sent_at) : null,
-            stage1Confirmed: s1?.confirmed_at ? utcToKSTDate(s1.confirmed_at) : null,
-            stage2Sent: s2?.sent_at ? utcToKSTDate(s2.sent_at) : null,
-            stage2Confirmed: s2?.confirmed_at ? utcToKSTDate(s2.confirmed_at) : null,
+            notices: s1,
+            latest: s1[0] ?? null,
+            received: receivedList[0] ?? null,
+            stage1Sent: sentS1?.sent_at ? utcToKSTDate(sentS1.sent_at) : null,
+            stage1Confirmed: confirmedS1?.confirmed_at ? utcToKSTDate(confirmedS1.confirmed_at) : null,
+            planDays: plans[0] ? plans[0].plan_days : null,
+            stage2Sent: sentS2?.sent_at ? utcToKSTDate(sentS2.sent_at) : null,
+            stage2Confirmed: confirmedS2?.confirmed_at ? utcToKSTDate(confirmedS2.confirmed_at) : null,
           }
         })
 
       if (!active) return
       if (nErr) setNoticeError(nErr.message)
+      else if (rErrMsg) setNoticeError(`사용계획 조회 실패: ${rErrMsg}`)
+      setEmployees(emps)
       setRows(list)
+      setTestNotices(notices.filter((n) => n.mode === 'test'))
+      setRepliesByNotice(replyMap)
       setLoading(false)
     }
     load()
     return () => { active = false }
-  }, [supabase, year, today])
+  }, [supabase, year, today, reloadKey])
 
   const phase = legalPhase(today, year)
-  const replyDeadline = addDaysYMD(today, 10)
+  const inLegalWindow = today >= `${year}-07-01` && today <= `${year}-07-10`
   const exampleDate = addDaysYMD(today, 7)
+  const empName = (id: string) => employees.find((e) => e.id === id)?.name ?? '(알 수 없음)'
 
-  function openStage1(r: TargetRow) {
-    const mail = buildStage1Email({ name: r.name, year, remainingDays: r.remaining, replyDeadline })
-    setPreview({ ...mail, title: `1차 촉구 미리보기 — ${r.name}` })
+  function legalBlockReason(r: TargetRow): string | null {
+    if (!inLegalWindow) return `법정 기간(${year}-07-01~07-10) 아님`
+    if (!(r.remaining > 0)) return '잔여 0일'
+    if (!r.emp.email?.trim()) return '이메일 없음'
+    return null
   }
 
-  function openStage2(r: TargetRow) {
-    const mail = buildStage2Email({ name: r.name, year, designatedDates: [exampleDate] })
-    setPreview({ ...mail, title: `2차 지정 통보 미리보기 (예시 날짜) — ${r.name}` })
+  function stage1Preview(e: EmployeeRow, r: { granted: number; used: number; remaining: number }) {
+    return buildStage1Email({
+      name: e.name, year, baseDate: today, grantedDays: r.granted, usedDays: r.used, remainingDays: r.remaining,
+    })
   }
 
+  function openStage1Preview(r: TargetRow) {
+    setPreview({ ...stage1Preview(r.emp, r), title: `1차 촉구 미리보기 — ${r.emp.name}` })
+  }
+
+  function openStage2Preview(r: TargetRow) {
+    const mail = buildStage2Email({ name: r.emp.name, year, designatedDates: [exampleDate] })
+    setPreview({ ...mail, title: `2차 지정 통보 미리보기 (예시 날짜, 4단계에서 재작성 예정) — ${r.emp.name}` })
+  }
+
+  const legalCount = rows.filter((r) => r.latest).length
+
   return (
     <div className="min-h-screen bg-gray-50 p-6">
-      <div className="max-w-6xl mx-auto space-y-4">
-        <div className="flex items-center gap-3">
+      <div className="max-w-[1400px] mx-auto space-y-4">
+        <div className="flex flex-wrap items-center gap-3">
           <h2 className="text-lg font-bold text-gray-900">📨 연차 사용촉진 (근로기준법 제61조)</h2>
           <select
             value={year}
@@ -174,7 +292,8 @@ export default function LeavePromotionTab() {
           >
             {years.map((y) => <option key={y} value={y}>{y}년</option>)}
           </select>
-          <span className="text-xs text-gray-500">조회·미리보기 전용 (발송 기능 없음)</span>
+          <button type="button" onClick={reload} className="text-xs px-2 py-1 rounded-md border border-gray-300 bg-white hover:bg-gray-50">새로고침</button>
+          <span className="text-xs text-gray-500">자동 발송 없음 — 모든 발송은 버튼 클릭으로만</span>
         </div>
 
         {/* 법정 시기 안내 */}
@@ -188,10 +307,16 @@ export default function LeavePromotionTab() {
           </span>
         </div>
 
+        {flash && (
+          <div className={`text-sm rounded-lg p-3 ${flash.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-700'}`}>
+            {flash.text}
+            <button type="button" onClick={() => setFlash(null)} className="ml-3 text-xs underline">닫기</button>
+          </div>
+        )}
         {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg p-3">조회 오류: {error}</div>}
         {noticeError && (
           <div className="bg-amber-50 text-amber-800 text-xs rounded-lg p-3">
-            촉진 통보 기록 조회 실패(테이블 미생성 가능) — 발송·확인 칸은 &quot;-&quot;로 표시합니다. ({noticeError})
+            촉진 통보 기록 조회 실패(테이블 미생성 가능) — 발송·도달 칸은 &quot;-&quot;로 표시합니다. ({noticeError})
           </div>
         )}
 
@@ -199,75 +324,475 @@ export default function LeavePromotionTab() {
           <table className="w-full text-sm">
             <thead className="bg-gray-50 text-gray-600 text-xs">
               <tr>
-                <th className="px-3 py-2 text-left">이름</th>
-                <th className="px-3 py-2 text-right">부여</th>
-                <th className="px-3 py-2 text-right">사용</th>
-                <th className="px-3 py-2 text-right">잔여</th>
-                <th className="px-3 py-2 text-center">이메일</th>
-                <th className="px-3 py-2 text-center">1차 발송</th>
-                <th className="px-3 py-2 text-center">1차 확인</th>
-                <th className="px-3 py-2 text-center">2차 발송</th>
-                <th className="px-3 py-2 text-center">2차 확인</th>
-                <th className="px-3 py-2 text-center">미리보기</th>
+                <th className="px-2 py-2 text-left">이름</th>
+                <th className="px-2 py-2 text-right">부여</th>
+                <th className="px-2 py-2 text-right">사용</th>
+                <th className="px-2 py-2 text-right">잔여</th>
+                <th className="px-2 py-2 text-center">이메일</th>
+                <th className="px-2 py-2 text-center">1차 발송</th>
+                <th className="px-2 py-2 text-center">1차 확인</th>
+                <th className="px-2 py-2 text-center">도달</th>
+                <th className="px-2 py-2 text-center">도달일</th>
+                <th className="px-2 py-2 text-center">회신 기한</th>
+                <th className="px-2 py-2 text-right">제출 계획</th>
+                <th className="px-2 py-2 text-right">미지정</th>
+                <th className="px-2 py-2 text-center">2차 발송</th>
+                <th className="px-2 py-2 text-center">2차 확인</th>
+                <th className="px-2 py-2 text-left">작업</th>
               </tr>
             </thead>
             <tbody>
               {loading ? (
-                <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-400">불러오는 중…</td></tr>
+                <tr><td colSpan={15} className="px-3 py-6 text-center text-gray-400">불러오는 중…</td></tr>
               ) : rows.length === 0 ? (
-                <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-400">대상 직원이 없습니다.</td></tr>
-              ) : rows.map((r) => (
-                <tr key={r.id} className="border-t border-gray-100">
-                  <td className="px-3 py-2 font-medium text-gray-900">{r.name}</td>
-                  <td className="px-3 py-2 text-right">{fmtDays(r.granted)}</td>
-                  <td className="px-3 py-2 text-right">{fmtDays(r.used)}</td>
-                  <td className={`px-3 py-2 text-right font-semibold ${r.remaining > 0 ? 'text-indigo-700' : 'text-gray-400'}`}>{fmtDays(r.remaining)}</td>
-                  <td className="px-3 py-2 text-center">{r.hasEmail ? '있음' : <span className="text-red-600">없음</span>}</td>
-                  <td className="px-3 py-2 text-center text-gray-600">{r.stage1Sent ?? '-'}</td>
-                  <td className="px-3 py-2 text-center text-gray-600">{r.stage1Confirmed ?? '-'}</td>
-                  <td className="px-3 py-2 text-center text-gray-600">{r.stage2Sent ?? '-'}</td>
-                  <td className="px-3 py-2 text-center text-gray-600">{r.stage2Confirmed ?? '-'}</td>
-                  <td className="px-3 py-2 text-center whitespace-nowrap">
-                    <button type="button" onClick={() => openStage1(r)}
-                      className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50 mr-1">1차 미리보기</button>
-                    <button type="button" onClick={() => openStage2(r)}
-                      className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 미리보기</button>
-                  </td>
-                </tr>
-              ))}
+                <tr><td colSpan={15} className="px-3 py-6 text-center text-gray-400">대상 직원이 없습니다.</td></tr>
+              ) : rows.map((r) => {
+                const block = legalBlockReason(r)
+                const unassigned = r.planDays === null ? null : Math.max(0, r.remaining - r.planDays)
+                const failed = r.latest?.send_status === 'failed'
+                return (
+                  <tr key={r.emp.id} className="border-t border-gray-100 align-top">
+                    <td className="px-2 py-2 font-medium text-gray-900 whitespace-nowrap">{r.emp.name}</td>
+                    <td className="px-2 py-2 text-right">{fmtDays(r.granted)}</td>
+                    <td className="px-2 py-2 text-right">{fmtDays(r.used)}</td>
+                    <td className={`px-2 py-2 text-right font-semibold ${r.remaining > 0 ? 'text-indigo-700' : 'text-gray-400'}`}>{fmtDays(r.remaining)}</td>
+                    <td className="px-2 py-2 text-center">{r.emp.email?.trim() ? '있음' : <span className="text-red-600">없음</span>}</td>
+                    <td className="px-2 py-2 text-center text-gray-600 whitespace-nowrap">
+                      {r.stage1Sent ?? '-'}
+                      {r.notices.length > 1 && <div className="text-[10px] text-gray-400">총 {r.notices.length}건</div>}
+                      {failed && <div className="text-[10px] text-red-600" title={r.latest?.send_error ?? ''}>최근 발송 실패</div>}
+                    </td>
+                    <td className="px-2 py-2 text-center text-gray-600">{r.stage1Confirmed ?? '-'}</td>
+                    <td className={`px-2 py-2 text-center ${r.received ? 'text-green-700 font-semibold' : r.latest ? 'text-amber-700' : 'text-gray-400'}`}>
+                      {r.latest ? reachLabel(r.received) : '-'}
+                    </td>
+                    <td className="px-2 py-2 text-center text-gray-600">{r.received?.received_at ? utcToKSTDate(r.received.received_at) : '-'}</td>
+                    <td className="px-2 py-2 text-center text-gray-600">{r.received?.reply_deadline ?? '-'}</td>
+                    <td className="px-2 py-2 text-right">{r.planDays === null ? '-' : fmtDays(r.planDays)}</td>
+                    <td className="px-2 py-2 text-right">{unassigned === null ? (r.received ? fmtDays(r.remaining) : '-') : fmtDays(unassigned)}</td>
+                    <td className="px-2 py-2 text-center text-gray-600">{r.stage2Sent ?? '-'}</td>
+                    <td className="px-2 py-2 text-center text-gray-600">{r.stage2Confirmed ?? '-'}</td>
+                    <td className="px-2 py-2">
+                      <div className="flex flex-wrap gap-1">
+                        {!r.received && (
+                          <button type="button" disabled={!!block}
+                            onClick={() => setSendModal({ kind: 'legal', row: r })}
+                            title={block ?? ''}
+                            className="text-xs px-2 py-1 rounded-md bg-indigo-600 text-white disabled:bg-gray-200 disabled:text-gray-500">
+                            {r.latest ? '재발송' : '1차 발송'}
+                          </button>
+                        )}
+                        {!r.received && r.latest && !r.latest.paper_delivered_at && (
+                          <button type="button" onClick={() => setPaperModal({ notice: r.latest!, employeeName: r.emp.name })}
+                            className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">종이 교부 등록</button>
+                        )}
+                        {r.received && (
+                          <button type="button" onClick={() => setReplyModal({ notice: r.received!, employeeName: r.emp.name, remaining: r.remaining })}
+                            className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">대리 등록</button>
+                        )}
+                        <button type="button" onClick={() => setSendModal({ kind: 'test', employeeId: r.emp.id })}
+                          className="text-xs px-2 py-1 rounded-md border border-amber-300 text-amber-800 hover:bg-amber-50">테스트 발송</button>
+                        <button type="button" onClick={() => openStage1Preview(r)}
+                          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">1차 미리보기</button>
+                        <button type="button" onClick={() => openStage2Preview(r)}
+                          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 미리보기</button>
+                      </div>
+                      {!r.received && block && <div className="text-[10px] text-gray-500 mt-1">발송 불가: {block}</div>}
+                    </td>
+                  </tr>
+                )
+              })}
             </tbody>
           </table>
         </div>
         <p className="text-xs text-gray-500">
           대상: 재직(퇴사일 없음 또는 오늘 이후) · 연차 적용 대상(leave_exempt 아님). 부여는 해당 연도 leave_balance.total_granted(없으면 회사 규칙 계산),
-          사용은 해당 연도 휴가 신청 기록 합산(연차·금요휴무 1일, 반차 0.5일).
+          사용은 해당 연도 휴가 신청 기록 합산(연차·금요휴무 1일, 반차 0.5일). 표는 법정(legal) 통보만 집계합니다. 법정 1차 통보 {legalCount}명.
+          미지정 = 잔여 − 제출 계획.
         </p>
-      </div>
 
-      {preview && (
-        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setPreview(null)}>
-          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
-            <div className="px-6 py-4 border-b border-gray-100">
-              <h3 className="text-base font-bold text-gray-900">{preview.title}</h3>
-              <p className="text-xs text-gray-500 mt-0.5">미리보기 전용 — 발송되지 않습니다. 확인 링크는 3단계에서 실제 주소로 채워집니다.</p>
-            </div>
-            <div className="px-6 py-4 overflow-y-auto space-y-3">
-              <div>
-                <div className="text-xs text-gray-500 mb-1">제목</div>
-                <div className="text-sm font-semibold text-gray-900">{preview.subject}</div>
-              </div>
-              <div>
-                <div className="text-xs text-gray-500 mb-1">본문</div>
-                <pre className="text-sm text-gray-800 whitespace-pre-wrap font-sans bg-gray-50 rounded-lg p-4 border border-gray-100">{preview.body}</pre>
+        {/* 테스트 기록 */}
+        <div className="bg-white border border-gray-200 rounded-xl">
+          <button type="button" onClick={() => setShowTests((v) => !v)}
+            className="w-full text-left px-4 py-3 text-sm font-semibold text-gray-800 flex items-center justify-between">
+            <span>🧪 테스트 발송 기록 ({testNotices.length}건) — 법정 집계에서 제외</span>
+            <span className="text-xs text-gray-500">{showTests ? '접기 ▲' : '펼치기 ▼'}</span>
+          </button>
+          {showTests && (
+            <div className="border-t border-gray-100 overflow-x-auto">
+              <div className="px-4 pt-3">
+                <button type="button" onClick={() => setSendModal({ kind: 'test', employeeId: '' })}
+                  className="text-xs px-2 py-1 rounded-md border border-amber-300 text-amber-800 hover:bg-amber-50">+ 직원 선택해 테스트 발송</button>
               </div>
+              <table className="w-full text-xs mt-2">
+                <thead className="bg-gray-50 text-gray-600">
+                  <tr>
+                    <th className="px-2 py-2 text-left">직원</th>
+                    <th className="px-2 py-2 text-left">받는 메일</th>
+                    <th className="px-2 py-2 text-center">상태</th>
+                    <th className="px-2 py-2 text-center">발송</th>
+                    <th className="px-2 py-2 text-center">확인</th>
+                    <th className="px-2 py-2 text-center">도달</th>
+                    <th className="px-2 py-2 text-center">회신 기한</th>
+                    <th className="px-2 py-2 text-right">계획</th>
+                    <th className="px-2 py-2 text-left">작업</th>
+                  </tr>
+                </thead>
+                <tbody>
+                  {testNotices.length === 0 ? (
+                    <tr><td colSpan={9} className="px-3 py-4 text-center text-gray-400">테스트 기록이 없습니다.</td></tr>
+                  ) : testNotices.map((n) => {
+                    const rep = repliesByNotice[n.id]
+                    const emp = employees.find((e) => e.id === n.employee_id)
+                    const st = emp ? rows.find((r) => r.emp.id === emp.id) : undefined
+                    return (
+                      <tr key={n.id} className="border-t border-gray-100">
+                        <td className="px-2 py-2">{empName(n.employee_id)}</td>
+                        <td className="px-2 py-2">{n.email_to}</td>
+                        <td className={`px-2 py-2 text-center ${n.send_status === 'failed' ? 'text-red-600' : ''}`} title={n.send_error ?? ''}>{n.send_status}</td>
+                        <td className="px-2 py-2 text-center">{kstDateTime(n.sent_at)}</td>
+                        <td className="px-2 py-2 text-center">{kstDateTime(n.confirmed_at)}</td>
+                        <td className="px-2 py-2 text-center">{n.received_at ? `${reachLabel(n)} ${kstDateTime(n.received_at)}` : '미도달'}</td>
+                        <td className="px-2 py-2 text-center">{n.reply_deadline ?? '-'}</td>
+                        <td className="px-2 py-2 text-right">{rep ? fmtDays(rep.plan_days) : '-'}</td>
+                        <td className="px-2 py-2">
+                          <div className="flex flex-wrap gap-1">
+                            {!n.paper_delivered_at && !n.received_at && (
+                              <button type="button" onClick={() => setPaperModal({ notice: n, employeeName: empName(n.employee_id) })}
+                                className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">종이 교부 등록</button>
+                            )}
+                            {n.received_at && (
+                              <button type="button"
+                                onClick={() => setReplyModal({ notice: n, employeeName: empName(n.employee_id), remaining: st?.remaining ?? Number.POSITIVE_INFINITY })}
+                                className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">대리 등록</button>
+                            )}
+                            <button type="button" onClick={() => openPrintWindow(n)}
+                              className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">본문 인쇄</button>
+                          </div>
+                        </td>
+                      </tr>
+                    )
+                  })}
+                </tbody>
+              </table>
+              <p className="px-4 py-3 text-[11px] text-gray-500">
+                테스트 기록은 삭제 권한이 없어 남아 있습니다(증빙 테이블 DELETE 금지). mode=&apos;test&apos; 로 구분되어 법정 집계·발송 판단에 쓰이지 않습니다.
+              </p>
             </div>
-            <div className="px-6 py-3 border-t border-gray-100 flex justify-end">
-              <button type="button" onClick={() => setPreview(null)}
-                className="text-sm px-4 py-1.5 rounded-lg bg-gray-800 text-white hover:bg-gray-700">닫기</button>
-            </div>
-          </div>
+          )}
         </div>
+      </div>
+
+      {/* 미리보기 모달 */}
+      {preview && (
+        <Modal title={preview.title} onClose={() => setPreview(null)}
+          subtitle="미리보기 전용 — 발송되지 않습니다. 실제 발송 본문에는 확인 링크와 담당자·연락처(환경변수)가 들어갑니다.">
+          <MailView mail={preview} />
+        </Modal>
+      )}
+
+      {sendModal && (
+        <SendDialog
+          modal={sendModal}
+          year={year}
+          today={today}
+          employees={employees.filter((e) => isEmployed(e.resign_date, today))}
+          rows={rows}
+          defaultTestEmail={adminEmail}
+          buildPreview={stage1Preview}
+          onClose={() => setSendModal(null)}
+          onDone={(ok, text) => { setFlash({ ok, text }); setSendModal(null); reload() }}
+        />
       )}
+
+      {paperModal && (
+        <PaperDialog
+          modal={paperModal}
+          onClose={() => setPaperModal(null)}
+          onDone={(ok, text) => { setFlash({ ok, text }); setPaperModal(null); reload() }}
+        />
+      )}
+
+      {replyModal && (
+        <ReplyDialog
+          modal={replyModal}
+          year={year}
+          today={today}
+          onClose={() => setReplyModal(null)}
+          onDone={(ok, text) => { setFlash({ ok, text }); setReplyModal(null); reload() }}
+        />
+      )}
+    </div>
+  )
+}
+
+// ─────────────────────────────────────────────────────
+// 공용 모달
+// ─────────────────────────────────────────────────────
+function Modal({ title, subtitle, onClose, children, footer }: {
+  title: string; subtitle?: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode
+}) {
+  return (
+    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
+      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
+        <div className="px-6 py-4 border-b border-gray-100">
+          <h3 className="text-base font-bold text-gray-900">{title}</h3>
+          {subtitle && <p className="text-xs text-gray-500 mt-0.5">{subtitle}</p>}
+        </div>
+        <div className="px-6 py-4 overflow-y-auto space-y-3">{children}</div>
+        <div className="px-6 py-3 border-t border-gray-100 flex justify-end gap-2">
+          {footer}
+          <button type="button" onClick={onClose}
+            className="text-sm px-4 py-1.5 rounded-lg border border-gray-300 hover:bg-gray-50">닫기</button>
+        </div>
+      </div>
     </div>
   )
 }
+
+function MailView({ mail }: { mail: PromotionEmail }) {
+  return (
+    <>
+      <div>
+        <div className="text-xs text-gray-500 mb-1">제목</div>
+        <div className="text-sm font-semibold text-gray-900">{mail.subject}</div>
+      </div>
+      <div>
+        <div className="text-xs text-gray-500 mb-1">본문</div>
+        <pre className="text-sm text-gray-800 whitespace-pre-wrap font-sans bg-gray-50 rounded-lg p-4 border border-gray-100">{mail.body}</pre>
+      </div>
+    </>
+  )
+}
+
+// ─────────────────────────────────────────────────────
+// 발송 (법정 / 테스트)
+// ─────────────────────────────────────────────────────
+function SendDialog({ modal, year, today, employees, rows, defaultTestEmail, buildPreview, onClose, onDone }: {
+  modal: SendModal
+  year: number
+  today: string
+  employees: EmployeeRow[]
+  rows: TargetRow[]
+  defaultTestEmail: string
+  buildPreview: (e: EmployeeRow, r: { granted: number; used: number; remaining: number }) => PromotionEmail
+  onClose: () => void
+  onDone: (ok: boolean, text: string) => void
+}) {
+  const isTest = modal.kind === 'test'
+  const [employeeId, setEmployeeId] = useState(modal.kind === 'legal' ? modal.row.emp.id : modal.employeeId)
+  const [testEmail, setTestEmail] = useState(defaultTestEmail)
+  const [agree, setAgree] = useState(false)
+  const [sending, setSending] = useState(false)
+  const [err, setErr] = useState('')
+
+  const emp = employees.find((e) => e.id === employeeId) ?? null
+  const row = rows.find((r) => r.emp.id === employeeId)
+  // 테스트에서 표에 없는 직원(leave_exempt 등)은 잔여 정보 없이 미리보기 (실제 값은 서버에서 계산)
+  const stats = row ? { granted: row.granted, used: row.used, remaining: row.remaining } : { granted: 0, used: 0, remaining: 0 }
+  const mail = emp ? buildPreview(emp, stats) : null
+  const isResend = modal.kind === 'legal' && !!modal.row.latest
+
+  async function send() {
+    if (!emp) { setErr('직원을 선택해 주세요.'); return }
+    if (isTest && !testEmail.trim()) { setErr('받을 이메일을 입력해 주세요.'); return }
+    if (!isTest && !agree) { setErr('발송 확인에 체크해 주세요.'); return }
+    setSending(true); setErr('')
+    try {
+      const res = await fetch('/api/leave-promotion/send', {
+        method: 'POST',
+        headers: { 'Content-Type': 'application/json' },
+        body: JSON.stringify({ employee_id: emp.id, leave_year: year, mode: isTest ? 'test' : 'legal', test_email: isTest ? testEmail.trim() : undefined }),
+      })
+      const json = await res.json().catch(() => ({}))
+      if (!res.ok || !json.ok) {
+        // 발송 실패도 기록은 남으므로 목록을 새로 고친다
+        onDone(false, `${emp.name}: ${json.error || '발송 실패'}`)
+        return
+      }
+      onDone(true, `${emp.name}: ${isTest ? `테스트 메일을 ${json.to} 로 발송했습니다.` : `${json.resend ? '재발송' : '1차 촉구'} 메일을 발송했습니다.`}`)
+    } catch {
+      setErr('네트워크 오류가 발생했습니다.')
+    } finally {
+      setSending(false)
+    }
+  }
+
+  return (
+    <Modal
+      title={isTest ? '🧪 테스트 발송' : `${isResend ? '재발송' : '1차 촉구 발송'} — ${emp?.name ?? ''}`}
+      subtitle={isTest
+        ? '테스트 메일은 입력한 이메일로만 발송되며 직원에게는 발송되지 않습니다. 제목 앞에 [테스트]가 붙고 법정 집계에서 제외됩니다.'
+        : `법정 통보로 ${emp?.email ?? ''} 에 발송합니다. 아래는 미리보기이며, 실제 본문에는 확인 링크와 담당자 정보가 들어갑니다.`}
+      onClose={onClose}
+      footer={
+        <button type="button" onClick={send} disabled={sending || !emp}
+          className={`text-sm px-4 py-1.5 rounded-lg text-white disabled:opacity-50 ${isTest ? 'bg-amber-600 hover:bg-amber-700' : 'bg-indigo-600 hover:bg-indigo-700'}`}>
+          {sending ? '발송 중…' : isTest ? '테스트 발송' : '발송'}
+        </button>
+      }
+    >
+      {isTest && (
+        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
+          <label className="text-xs text-gray-600">직원 (PIN 확인은 이 직원의 PIN으로 합니다)
+            <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}
+              className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm">
+              <option value="">선택</option>
+              {employees.map((e) => <option key={e.id} value={e.id}>{e.name}{e.leave_exempt ? ' (연차 제외)' : ''}</option>)}
+            </select>
+          </label>
+          <label className="text-xs text-gray-600">받을 이메일
+            <input type="email" value={testEmail} onChange={(e) => setTestEmail(e.target.value)}
+              className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
+          </label>
+        </div>
+      )}
+      {mail && <MailView mail={{ ...mail, subject: isTest ? `[테스트] ${mail.subject}` : mail.subject }} />}
+      {!isTest && (
+        <label className="flex items-start gap-2 text-sm text-gray-800">
+          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-1" />
+          <span>{year}년 법정 1차 촉구 통보로 발송합니다. (오늘 {today}, 발송 기록은 삭제할 수 없습니다)</span>
+        </label>
+      )}
+      {err && <div className="text-sm text-red-600">{err}</div>}
+    </Modal>
+  )
+}
+
+// ─────────────────────────────────────────────────────
+// 종이 교부 등록
+// ─────────────────────────────────────────────────────
+function PaperDialog({ modal, onClose, onDone }: {
+  modal: PaperModal; onClose: () => void; onDone: (ok: boolean, text: string) => void
+}) {
+  const [deliveredAt, setDeliveredAt] = useState(nowKSTLocalInput())
+  const [deliveredBy, setDeliveredBy] = useState('')
+  const [note, setNote] = useState('')
+  const [saving, setSaving] = useState(false)
+  const [err, setErr] = useState('')
+
+  async function save() {
+    if (!deliveredBy.trim()) { setErr('교부자 이름을 입력해 주세요.'); return }
+    setSaving(true); setErr('')
+    try {
+      const res = await fetch('/api/leave-promotion/paper', {
+        method: 'POST',
+        headers: { 'Content-Type': 'application/json' },
+        body: JSON.stringify({ notice_id: modal.notice.id, delivered_at: deliveredAt, delivered_by: deliveredBy.trim(), note }),
+      })
+      const json = await res.json().catch(() => ({}))
+      if (!res.ok || !json.ok) { setErr(json.error || '등록 실패'); return }
+      onDone(true, `${modal.employeeName}: 종이 교부를 등록했습니다.${json.reply_deadline ? ` 회신 기한 ${json.reply_deadline}` : ''}`)
+    } catch {
+      setErr('네트워크 오류가 발생했습니다.')
+    } finally {
+      setSaving(false)
+    }
+  }
+
+  return (
+    <Modal
+      title={`종이 교부 등록 — ${modal.employeeName}`}
+      subtitle="통보서를 직원에게 직접 건넨 일시를 등록합니다. 아직 도달 기록이 없으면 이 일시가 도달 시각이 되고 회신 기한이 계산됩니다. 한 번 등록하면 수정할 수 없습니다."
+      onClose={onClose}
+      footer={
+        <button type="button" onClick={save} disabled={saving}
+          className="text-sm px-4 py-1.5 rounded-lg bg-indigo-600 text-white disabled:opacity-50">{saving ? '저장 중…' : '등록'}</button>
+      }
+    >
+      <div>
+        <button type="button" onClick={() => openPrintWindow(modal.notice)}
+          className="text-xs px-3 py-1.5 rounded-lg border border-gray-300 hover:bg-gray-50">🖨️ 통보서 인쇄 (수령 서명란 포함)</button>
+      </div>
+      <label className="block text-xs text-gray-600">교부 일시 (KST)
+        <input type="datetime-local" value={deliveredAt} onChange={(e) => setDeliveredAt(e.target.value)}
+          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
+      </label>
+      <label className="block text-xs text-gray-600">교부자
+        <input type="text" value={deliveredBy} maxLength={50} onChange={(e) => setDeliveredBy(e.target.value)}
+          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
+      </label>
+      <label className="block text-xs text-gray-600">메모 (선택)
+        <textarea value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)}
+          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
+      </label>
+      {err && <div className="text-sm text-red-600">{err}</div>}
+    </Modal>
+  )
+}
+
+// ─────────────────────────────────────────────────────
+// 사용계획 대리 등록
+// ─────────────────────────────────────────────────────
+function ReplyDialog({ modal, year, today, onClose, onDone }: {
+  modal: ReplyModal; year: number; today: string; onClose: () => void; onDone: (ok: boolean, text: string) => void
+}) {
+  const [items, setItems] = useState<PlanItem[]>([{ date: '', unit: 'FULL' }])
+  const [note, setNote] = useState('')
+  const [saving, setSaving] = useState(false)
+  const [errs, setErrs] = useState<string[]>([])
+
+  const filled = items.filter((i) => i.date)
+  const total = sumPlanDays(filled)
+
+  async function save() {
+    const v = validatePlan(filled, { today, leaveYear: year, remainingDays: modal.remaining, existingDates: new Set() })
+    if (v.length) { setErrs(v); return }
+    setSaving(true); setErrs([])
+    try {
+      const res = await fetch('/api/leave-promotion/admin-reply', {
+        method: 'POST',
+        headers: { 'Content-Type': 'application/json' },
+        body: JSON.stringify({ notice_id: modal.notice.id, plan: filled, note }),
+      })
+      const json = await res.json().catch(() => ({}))
+      if (!res.ok || !json.ok) { setErrs(json.errors?.length ? json.errors : [json.error || '등록 실패']); return }
+      onDone(true, `${modal.employeeName}: 사용계획 ${fmtDays(json.plan_days)}일을 대리 등록했습니다.`)
+    } catch {
+      setErrs(['네트워크 오류가 발생했습니다.'])
+    } finally {
+      setSaving(false)
+    }
+  }
+
+  return (
+    <Modal
+      title={`사용계획 대리 등록 — ${modal.employeeName}`}
+      subtitle="직원이 종이·구두로 제출한 사용계획을 입력합니다. 기존 휴가 날짜와의 중복은 서버에서 확인합니다. 일부 일수만 등록해도 됩니다."
+      onClose={onClose}
+      footer={
+        <button type="button" onClick={save} disabled={saving || filled.length === 0}
+          className="text-sm px-4 py-1.5 rounded-lg bg-indigo-600 text-white disabled:opacity-50">{saving ? '저장 중…' : '등록'}</button>
+      }
+    >
+      <div className="space-y-2">
+        {items.map((it, idx) => (
+          <div key={idx} className="flex items-center gap-2">
+            <input type="date" value={it.date} min={today} max={`${year}-12-31`}
+              onChange={(e) => setItems((p) => p.map((x, i) => i === idx ? { ...x, date: e.target.value } : x))}
+              className="border border-gray-300 rounded-lg px-2 py-1 text-sm" />
+            <select value={it.unit}
+              onChange={(e) => setItems((p) => p.map((x, i) => i === idx ? { ...x, unit: e.target.value as PlanUnit } : x))}
+              className="border border-gray-300 rounded-lg px-2 py-1 text-sm">
+              <option value="FULL">종일</option>
+              <option value="AM">오전 반차</option>
+              <option value="PM">오후 반차</option>
+            </select>
+            <button type="button" onClick={() => setItems((p) => p.filter((_, i) => i !== idx))}
+              className="text-xs text-red-500">삭제</button>
+          </div>
+        ))}
+        <button type="button" onClick={() => setItems((p) => [...p, { date: '', unit: 'FULL' }])}
+          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">+ 날짜 추가</button>
+      </div>
+      <div className={`text-sm font-semibold ${total > modal.remaining ? 'text-red-600' : 'text-gray-900'}`}>
+        합계 {fmtDays(total)}일 / 잔여 {Number.isFinite(modal.remaining) ? `${fmtDays(modal.remaining)}일` : '서버에서 확인'}
+      </div>
+      <label className="block text-xs text-gray-600">메모 (선택 — 제출 방식 등)
+        <textarea value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)}
+          className="mt-1 w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
+      </label>
+      {errs.length > 0 && <ul className="text-xs text-red-600 list-disc pl-5">{errs.map((e, i) => <li key={i}>{e}</li>)}</ul>}
+    </Modal>
+  )
+}
```

---

## 수정 내역 (3단계 보고서 검토 후, 2026-12-15)

> 위 본문의 "먼저 확인이 필요한 사항" 1번(PIN 검증)과 2번(상단 메뉴)은 아래 수정 1·2로 처리했습니다. 수정 1은 DB 적용 전까지 효과가 없습니다.

### 수정 1. 로그인 없는 확인 페이지의 PIN 검증

**원인 (DB에서 확인됨)**
- `public.verify_employee_pin(uuid,text)`은 첫 줄에서 `auth.uid() IS NULL`이면 `'not authenticated'` 예외를 던집니다. 확인 페이지는 service_role로 호출하므로 항상 실패합니다.
- 기존 함수는 report-client.tsx, discard-client.tsx, pii-reveal에서 쓰고 있어 수정하지 않았습니다.

**1) SQL 초안에 함수 추가 (실행하지 않음)**
- 파일: `supabase/migrations_draft/leave_promotion_step3.sql`, 마지막 `commit;` 바로 앞(5번 블록).
- 추가 내용: `public.verify_employee_pin_server(p_employee_id uuid, p_pin text) returns text`
  - 속성: plpgsql, stable, security definer, `search_path = public`.
  - 동작: 지시서 원문 그대로입니다. `employees.pin`을 평문으로 비교하고, 로그인 검사는 하지 않습니다.
- 권한: `revoke all ... from public, anon, authenticated`로 회수하고 `grant execute ... to service_role`만 부여했습니다. 그래서 브라우저(anon·authenticated)에서는 호출할 수 없습니다.

**2) `lib/leave/promoServer.ts` 수정 (str_replace 1건)**
- 찾을 코드:
  ```ts
    // ※ verify_employee_pin 은 기존 코드 주석상 auth.uid() 가 필요할 수 있음(app/api/pii-reveal/route.ts:157).
    //   여기서는 로그인 세션이 없으므로 service_role 로 호출한다 — 함수 정의 확인 필요(보고서 참고).
    const { data: pinResult, error: pinErr } = await sb.rpc('verify_employee_pin', {
  ```
- 바꿀 코드:
  ```ts
    // service_role 전용 함수 사용(로그인 검사 없음, 비교 로직은 verify_employee_pin 과 동일)
    const { data: pinResult, error: pinErr } = await sb.rpc('verify_employee_pin_server', {
  ```
- 줄 단위 영향:
  - 260행: 주석 2줄을 1줄로 바꿨습니다(동작 영향 없음).
  - 261행: 호출하는 RPC 이름만 바뀌었습니다. 인자(`p_employee_id`, `p_pin`)와 반환 처리는 그대로입니다.
  - `verify_employee_pin_server`를 호출하는 곳은 이 함수 하나뿐입니다. 이 함수는 `/api/leave-notice/[token]/confirm`과 `/reply`에서만 쓰입니다.
  - 기존 `verify_employee_pin`을 쓰는 다른 화면에는 영향이 없습니다.

**3) 반환값 판정이 맞는지 확인 (`promoServer.ts` 266~282행, 변경 없음)**

| 새 함수 반환 | 코드 판정 | 시도 기록(result) | 응답 |
|---|---|---|---|
| RPC 오류(예: 함수 미적용) | `if (pinErr)` | `ERROR` | 500 "PIN 확인 중 오류…" |
| `'NOT_FOUND'` | `pinResult === 'NOT_SET' \|\| pinResult === 'NOT_FOUND'` | `NOT_SET` | 400 "PIN이 설정되지 않았습니다…" |
| `'NOT_SET'` | 같은 조건 | `NOT_SET` | 400 (같음) |
| `'WRONG'` | `pinResult !== 'OK'` | `WRONG_PIN` | 400 "남은 시도 n회", 5번째 실패면 429 |
| `'OK'` | 위 조건에 모두 해당하지 않음 | `OK` | 통과 |

- **결론: 네 가지 반환값이 모두 의도대로 처리됩니다.** 실패 횟수는 `WRONG_PIN`만 셉니다(`.in('result', ['OK','WRONG_PIN'])`). 따라서 `NOT_SET`·`NOT_FOUND`·`ERROR`는 차단 횟수에 들어가지 않습니다(pii-reveal과 같음).
- **참고(수정하지 않음):** 266행 로그 문구가 아직 `'[leave-notice] verify_employee_pin 오류:'`입니다. 서버 로그 문자열일 뿐 동작에는 영향이 없고, 지시 범위(rpc 호출과 주석)를 벗어나 바꾸지 않았습니다.

### 수정 2. 확인 페이지 상단 메뉴 숨김 (`components/TopNavWrapper.tsx`, 승인된 1줄)
- 찾을 코드: `const HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password"];`
- 바꿀 코드: `const HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password", "/leave-notice"];`
- **영향 범위 확인:**
  - `HIDE_NAV_PATHS`는 저장소 전체(app, components, lib, proxy.ts)에서 이 파일 8행(선언)과 70행 `const hide = HIDE_NAV_PATHS.some((p) => pathname.startsWith(p));`에서만 쓰입니다. `hide`는 133행 `if (hide) return null;`에서만 쓰입니다.
  - 그래서 `/leave-notice`로 시작하는 경로에서는 TopNav, 작업지시서 알림 모달, 사진 전송 버튼을 그리지 않습니다. 그 밖의 경로는 바뀌지 않습니다.
  - `startsWith("/leave-notice")`라서 `/leave-notice/...`가 숨겨집니다. 같은 접두어로 시작하는 다른 경로는 현재 없습니다(`/leave`, `/admin/leave-status`는 해당하지 않음).
  - 이 파일의 hook(useState·useRef·useEffect)은 `if (hide)` 앞에서 그대로 호출되므로 hook 순서는 바뀌지 않습니다. 70~133행 사이의 useEffect는 사진 전송 성공 메시지 타이머 하나뿐이라, 숨김 경로에서 추가로 실행되는 작업은 없습니다.
- IDE 힌트 4건(`createClient`, `playNotificationSound`, `channelRef`, `pageLoadTimeRef`가 쓰이지 않음)은 원래 있던 것으로 이번 수정과 관계없습니다.

```diff
diff --git a/components/TopNavWrapper.tsx b/components/TopNavWrapper.tsx
index dd1cca3..1581407 100644
--- a/components/TopNavWrapper.tsx
+++ b/components/TopNavWrapper.tsx
@@ -5,7 +5,7 @@ import { useEffect, useRef, useState } from "react";
 import { createClient } from "@/lib/supabase/browser";
 import type { RealtimeChannel } from "@supabase/supabase-js";
 
-const HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password"];
+const HIDE_NAV_PATHS = ["/login", "/accept-invite", "/reset-password", "/leave-notice"];
 
 type NewWoNotification = {
   id: string;
```

### 검증
- `.next` 삭제 후 `npx tsc --noEmit`: **통과** (exit 0)
- `npx next build`: **통과** (`✓ Compiled successfully`, exit 0)
- commit/push는 하지 않았습니다.

### 이 수정으로 바뀐 적용 순서
1. SQL Editor에서 `leave_promotion_notices.sql`을 실행한 뒤 `leave_promotion_step3.sql`을 실행합니다. step3에는 이제 `verify_employee_pin_server`가 포함되어 있습니다.
2. 함수 권한 확인:
   ```sql
   select p.oid::regprocedure, p.prosecdef, p.proacl
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'verify_employee_pin_server';
   -- proacl 에 service_role=X 만 있고 anon/authenticated/PUBLIC 이 없어야 함
   ```
3. 이후 F-5 테스트 절차 4번부터 진행합니다.

---

## 테스트 후 수정 (2026-12-15)

**테스트에서 확인된 문제 (DB 확인)**
- 직원 사용계획에 2026-12-25(성탄절, 공휴일)이 포함된 채 저장되었습니다.
- 오늘 날짜(2026-12-15)도 선택하고 저장할 수 있었습니다.

**수정 범위:** `planValidation.ts`, `reply/route.ts`, `admin-reply/route.ts`, `[token]/route.ts`(GET), `LeaveNoticeClient.tsx`, `LeavePromotionTab.tsx`(필요분 2줄). 모두 str_replace로 고쳤습니다.
- `replyDeadline.ts`, 발송 로직, `promoServer.ts`는 수정하지 않았습니다.
- 공휴일 판정은 기존 `promoServer.loadHolidayChecker`를 그대로 씁니다.

### [수정 1] 사용계획에서 공휴일 차단
| 파일 | 줄 | 변경 | 영향 |
|---|---|---|---|
| `lib/leave/planValidation.ts` | 5~6 | 머리 주석 규칙 문구 수정 | 동작 영향 없음 |
| 같은 파일 | 58 | `validatePlan`의 ctx에 **필수** 인자 `isHoliday: (ymd) => boolean` 추가 | 호출하는 곳 4곳(reply API, admin-reply API, 직원 화면, 관리자 화면)을 모두 함께 고쳤습니다. 빠뜨리면 컴파일 오류가 나도록 필수로 했습니다(tsc 통과) |
| 같은 파일 | 68~69 | 토·일이 아니면서 `ctx.isHoliday(p.date)`가 true이면 `"{date}: 공휴일은 선택할 수 없습니다."` | 토·일 공휴일은 토·일 오류 하나만 냅니다(중복 메시지 방지) |
| `app/api/leave-notice/[token]/reply/route.ts` | 11, 50 | import 추가, `loadHolidayChecker(today, {leave_year}-12-31)` 결과를 `isHoliday`로 전달 | 직원 링크 제출 서버 검증에 공휴일이 반영됩니다. 요청마다 공휴일 조회 1회(Google, 실패 시 date-holidays)가 추가됩니다 |
| `app/api/leave-promotion/admin-reply/route.ts` | 14, 49 | 같음 | 관리자 대리 등록 서버 검증에 공휴일이 반영됩니다 |
| `app/api/leave-notice/[token]/route.ts` (GET) | 10, 13, 46~54, 79~80 | import 추가. 오늘부터 연도 말까지 하루씩 `checker.isHoliday`로 판정해 `holidays: string[]`를 만들어 응답에 추가. `today`를 지역 변수로 바꿔 응답에 재사용 | 응답 필드 `holidays`가 추가되었고, 기존 필드는 그대로입니다. 연도 말이 지난 통보는 빈 배열입니다. **이 목록은 화면 표시용이고, 최종 검증은 reply API에서 다시 합니다** |
| `app/leave-notice/[token]/LeaveNoticeClient.tsx` | 55, 81 | `holidays` 상태(Set)를 두고 GET 응답으로 채움 | 표시와 선택 차단에만 씁니다 |
| 같은 파일 | 135 | 제출 전 화면 검증에 `isHoliday` 전달 | 공휴일이 포함되면 서버 호출 전에 막힙니다 |
| 같은 파일 | 299~308, 314 | 공휴일 칸은 선택할 수 없게 하고, 연한 빨강 배경과 "공휴일" 표시, 마우스 오버 제목을 붙임 | 달력 칸 렌더링만 바뀝니다 |
| `app/admin/hr/LeavePromotionTab.tsx` | 739~740 | 화면 검증에 `isHoliday: () => false`와 주석 추가 | **관리자 대리 등록 화면에서는 공휴일을 미리 막지 않고 서버 검증에 맡깁니다.** 이 화면은 브라우저 기본 `<input type="date">`라 특정 날짜를 비활성화할 수 없고, 관리자 화면에는 공휴일 목록 API가 없기 때문입니다. 공휴일을 넣고 등록하면 서버가 "공휴일은 선택할 수 없습니다" 오류를 돌려주고 모달에 표시됩니다 |

### [수정 2] 오늘 날짜 선택 불가 (내일부터)
| 파일 | 줄 | 변경 | 영향 |
|---|---|---|---|
| `lib/leave/planValidation.ts` | 66 | `p.date < ctx.today`를 `p.date <= ctx.today`로 바꾸고, 문구를 `"{date}: 오늘 이후 날짜만 선택할 수 있습니다."`로 변경 | 서버 두 곳과 화면 두 곳에 같은 규칙이 적용됩니다 |
| `app/leave-notice/[token]/LeaveNoticeClient.tsx` | 300 | 달력 비활성 조건 `date < today`를 `date <= today`로 변경 | 오늘 칸은 회색으로 바뀌고 누를 수 없습니다 |
| 같은 파일 | 282 | 안내 문구를 "(오늘·지난 날짜, 토·일, 공휴일, {연도말} 이후 선택 불가)"로 변경 | 문구만 바뀝니다 |
| `app/admin/hr/LeavePromotionTab.tsx` | 772 | 대리 등록 날짜 입력의 `min={today}`를 `min={addDaysYMD(today, 1)}`로 변경 | 날짜 선택기에서 오늘을 고를 수 없습니다. 직접 입력하면 서버와 화면 검증에서 막힙니다 |

### 이미 저장된 테스트 계획
- 12-15와 12-25가 들어간 기존 계획 행은 그대로 남아 있습니다. replies는 추가만 가능해 수정하거나 삭제할 수 없습니다.
- 새 계획을 제출하면 가장 최근 제출이 현재 계획이 되므로, 화면과 관리자 표에는 새 계획이 보입니다.
- 테스트 행이라 `mode='test'` 통보에 연결되어 있어 법정 집계에는 영향이 없습니다.

### 검증
- `.next` 삭제 후 `npx tsc --noEmit`: **통과** (exit 0)
- `npx next build`: **통과** (`✓ Compiled successfully`, exit 0)
- DB 없이 `validatePlan`만 jiti로 실행해 확인했습니다(오늘 2026-12-15, 공휴일 {2026-12-25}, 잔여 3일).
  - 12-15, 12-25, 12-26을 넣으면 오류 3건: "2026-12-15: 오늘 이후 날짜만 선택할 수 있습니다.", "2026-12-25: 공휴일은 선택할 수 없습니다.", "2026-12-26: 토·일은 선택할 수 없습니다."
  - 12-16(종일)과 12-24(오전)를 넣으면 오류 0건.
- 화면과 실제 API 재테스트는 하지 않았습니다. 배포 후 확인해 주세요.
  - 직원 화면: 달력에서 12-25가 "공휴일"로 표시되고 눌리지 않는지, 오늘(12-15)도 눌리지 않는지.
  - 관리자 대리 등록: 12-25를 입력하면 서버 오류가 표시되는지.
- commit/push는 하지 않았습니다.

### diff
```diff
diff --git a/app/admin/hr/LeavePromotionTab.tsx b/app/admin/hr/LeavePromotionTab.tsx
index fd2efe3..3273207 100644
--- a/app/admin/hr/LeavePromotionTab.tsx
+++ b/app/admin/hr/LeavePromotionTab.tsx
@@ -736,7 +736,8 @@ function ReplyDialog({ modal, year, today, onClose, onDone }: {
   const total = sumPlanDays(filled)
 
   async function save() {
-    const v = validatePlan(filled, { today, leaveYear: year, remainingDays: modal.remaining, existingDates: new Set() })
+    // 공휴일·기존 휴가 중복은 서버(admin-reply)에서 검증 — 화면에는 공휴일 목록이 없어 여기서는 통과시킴
+    const v = validatePlan(filled, { today, leaveYear: year, remainingDays: modal.remaining, existingDates: new Set(), isHoliday: () => false })
     if (v.length) { setErrs(v); return }
     setSaving(true); setErrs([])
     try {
@@ -768,7 +769,7 @@ function ReplyDialog({ modal, year, today, onClose, onDone }: {
       <div className="space-y-2">
         {items.map((it, idx) => (
           <div key={idx} className="flex items-center gap-2">
-            <input type="date" value={it.date} min={today} max={`${year}-12-31`}
+            <input type="date" value={it.date} min={addDaysYMD(today, 1)} max={`${year}-12-31`}
               onChange={(e) => setItems((p) => p.map((x, i) => i === idx ? { ...x, date: e.target.value } : x))}
               className="border border-gray-300 rounded-lg px-2 py-1 text-sm" />
             <select value={it.unit}
diff --git a/app/api/leave-notice/[token]/reply/route.ts b/app/api/leave-notice/[token]/reply/route.ts
index deb6c65..8738135 100644
--- a/app/api/leave-notice/[token]/reply/route.ts
+++ b/app/api/leave-notice/[token]/reply/route.ts
@@ -8,7 +8,7 @@ import { NextResponse } from 'next/server'
 import { todayKST } from '@/lib/utils/date'
 import { parsePlan, sumPlanDays, validatePlan } from '@/lib/leave/planValidation'
 import {
-  NOTICE_COLUMNS, TOKEN_RE, clientMeta, loadEmployee, loadExistingLeaveDates, loadLeaveStatus,
+  NOTICE_COLUMNS, TOKEN_RE, clientMeta, loadEmployee, loadExistingLeaveDates, loadHolidayChecker, loadLeaveStatus,
   serviceClient, verifyPinWithLock, type NoticeRecord,
 } from '@/lib/leave/promoServer'
 
@@ -47,7 +47,8 @@ export async function POST(req: Request, { params }: { params: Promise<{ token:
     // 입력값 검증을 PIN 확인보다 먼저 해서, 형식 오류로 PIN 시도 횟수가 쌓이지 않게 한다
     const status = await loadLeaveStatus(sb, emp, notice.leave_year)
     const existing = await loadExistingLeaveDates(sb, emp, today, `${notice.leave_year}-12-31`)
-    const errors = validatePlan(plan, { today, leaveYear: notice.leave_year, remainingDays: status.remaining, existingDates: existing })
+    const holidays = await loadHolidayChecker(today, `${notice.leave_year}-12-31`)
+    const errors = validatePlan(plan, { today, leaveYear: notice.leave_year, remainingDays: status.remaining, existingDates: existing, isHoliday: holidays.isHoliday })
     if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })
 
     const meta = clientMeta(req)
diff --git a/app/api/leave-notice/[token]/route.ts b/app/api/leave-notice/[token]/route.ts
index 4b466df..0e00f78 100644
--- a/app/api/leave-notice/[token]/route.ts
+++ b/app/api/leave-notice/[token]/route.ts
@@ -7,9 +7,10 @@
 import { NextResponse } from 'next/server'
 import { todayKST } from '@/lib/utils/date'
 import {
-  NOTICE_COLUMNS, TOKEN_RE, fmtKSTDateTime, loadEmployee, loadLeaveStatus, serviceClient,
+  NOTICE_COLUMNS, TOKEN_RE, fmtKSTDateTime, loadEmployee, loadHolidayChecker, loadLeaveStatus, serviceClient,
   type NoticeRecord,
 } from '@/lib/leave/promoServer'
+import { addDaysYMD } from '@/lib/leave/promotionTemplate'
 
 export const dynamic = 'force-dynamic'
 
@@ -43,6 +44,15 @@ export async function GET(_req: Request, { params }: { params: Promise<{ token:
     if (repErr) throw new Error(repErr.message)
     const latest = replies?.[0] ?? null
 
+    // 사용계획 선택 가능 기간(오늘 ~ 연도 말)의 공휴일 목록 — 화면 달력 표시·선택 차단용 (최종 검증은 reply API)
+    const today = todayKST()
+    const yearEnd = `${notice.leave_year}-12-31`
+    const holidays: string[] = []
+    if (today <= yearEnd) {
+      const checker = await loadHolidayChecker(today, yearEnd)
+      for (let d = today; d <= yearEnd; d = addDaysYMD(d, 1)) if (checker.isHoliday(d)) holidays.push(d)
+    }
+
     return NextResponse.json({
       ok: true,
       notice: {
@@ -66,7 +76,8 @@ export async function GET(_req: Request, { params }: { params: Promise<{ token:
         submitted_via: latest.submitted_via,
         submitted_at: fmtKSTDateTime(latest.submitted_at),
       } : null,
-      today: todayKST(),
+      holidays,
+      today,
     }, { headers: NO_STORE })
   } catch (e) {
     console.error('[leave-notice GET] 오류:', e)
diff --git a/app/api/leave-promotion/admin-reply/route.ts b/app/api/leave-promotion/admin-reply/route.ts
index c4e4727..6ee3d49 100644
--- a/app/api/leave-promotion/admin-reply/route.ts
+++ b/app/api/leave-promotion/admin-reply/route.ts
@@ -11,7 +11,7 @@ import { requireAdmin } from '@/lib/auth/require-admin'
 import { todayKST } from '@/lib/utils/date'
 import { parsePlan, sumPlanDays, validatePlan } from '@/lib/leave/planValidation'
 import {
-  UUID_RE, adminLabel, loadEmployee, loadExistingLeaveDates, loadLeaveStatus, serviceClient,
+  UUID_RE, adminLabel, loadEmployee, loadExistingLeaveDates, loadHolidayChecker, loadLeaveStatus, serviceClient,
 } from '@/lib/leave/promoServer'
 
 export async function POST(req: Request) {
@@ -46,7 +46,8 @@ export async function POST(req: Request) {
     if (!emp) return NextResponse.json({ ok: false, error: '직원을 찾을 수 없습니다.' }, { status: 400 })
     const status = await loadLeaveStatus(sb, emp, notice.leave_year)
     const existing = await loadExistingLeaveDates(sb, emp, today, `${notice.leave_year}-12-31`)
-    const errors = validatePlan(plan, { today, leaveYear: notice.leave_year, remainingDays: status.remaining, existingDates: existing })
+    const holidays = await loadHolidayChecker(today, `${notice.leave_year}-12-31`)
+    const errors = validatePlan(plan, { today, leaveYear: notice.leave_year, remainingDays: status.remaining, existingDates: existing, isHoliday: holidays.isHoliday })
     if (errors.length) return NextResponse.json({ ok: false, error: errors.join(' / '), errors }, { status: 400 })
 
     const by = await adminLabel(sb, auth.userId)
diff --git a/app/leave-notice/[token]/LeaveNoticeClient.tsx b/app/leave-notice/[token]/LeaveNoticeClient.tsx
index 3bb42f6..0678c3d 100644
--- a/app/leave-notice/[token]/LeaveNoticeClient.tsx
+++ b/app/leave-notice/[token]/LeaveNoticeClient.tsx
@@ -52,6 +52,7 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
   const [notice, setNotice] = useState<NoticeView | null>(null)
   const [latestPlan, setLatestPlan] = useState<LatestPlan>(null)
   const [today, setToday] = useState('')
+  const [holidays, setHolidays] = useState<Set<string>>(new Set())
 
   // 수령 확인
   const [confirmPin, setConfirmPin] = useState('')
@@ -77,6 +78,7 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
       setNotice(json.notice)
       setLatestPlan(json.latest_plan)
       setToday(json.today)
+      setHolidays(new Set<string>(Array.isArray(json.holidays) ? json.holidays : []))
       setCalYM((prev) => prev ?? { y: Number(json.today.slice(0, 4)), m: Number(json.today.slice(5, 7)) })
     } catch {
       setLoadError('네트워크 오류로 조회하지 못했습니다.')
@@ -130,6 +132,7 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
     // 화면에서 먼저 형식 검증 (기존 휴가 중복은 서버에서 확인)
     const errs = validatePlan(planItems, {
       today, leaveYear: notice.leave_year, remainingDays: notice.current_remaining, existingDates: new Set(),
+      isHoliday: (d) => holidays.has(d),
     })
     if (errs.length) { setReplyErrors(errs); return }
     if (!replyPin) { setReplyErrors(['PIN을 입력해 주세요.']); return }
@@ -276,7 +279,7 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
               <>
                 {deadlinePassed && <div className="text-xs text-red-600">회신 기한({notice.reply_deadline})이 지났습니다. 제출은 가능하며 제출 시각이 기록됩니다.</div>}
                 <div className="text-xs text-gray-500">
-                  날짜를 누를 때마다 종일 → 오전 반차 → 오후 반차 → 선택 해제 순으로 바뀝니다. 잔여일 일부만 제출해도 됩니다. (토·일, 오늘 이전, {yearEnd} 이후 선택 불가)
+                  날짜를 누를 때마다 종일 → 오전 반차 → 오후 반차 → 선택 해제 순으로 바뀝니다. 잔여일 일부만 제출해도 됩니다. (오늘·지난 날짜, 토·일, 공휴일, {yearEnd} 이후 선택 불가)
                 </div>
 
                 <div className="flex items-center justify-between">
@@ -293,18 +296,22 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
                   {Array.from({ length: firstDow }).map((_, i) => <div key={`b${i}`} />)}
                   {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((d) => {
                     const date = ymd(cal.y, cal.m, d)
-                    const disabled = date < today || date > yearEnd || isWeekendYMD(date)
+                    const isHol = holidays.has(date)
+                    const disabled = date <= today || date > yearEnd || isWeekendYMD(date) || isHol
                     const unit = plan[date]
                     return (
                       <button key={date} type="button" disabled={disabled} onClick={() => toggleDate(date)}
-                        className={`rounded-md py-2 border text-xs ${disabled
+                        title={isHol ? '공휴일' : undefined}
+                        className={`rounded-md py-2 border text-xs ${isHol
+                          ? 'text-red-400 border-transparent bg-red-50'
+                          : disabled
                           ? 'text-gray-300 border-transparent'
                           : unit === 'FULL' ? 'bg-indigo-600 text-white border-indigo-600'
                           : unit === 'AM' ? 'bg-sky-200 text-sky-900 border-sky-300'
                           : unit === 'PM' ? 'bg-cyan-200 text-cyan-900 border-cyan-300'
                           : 'border-gray-200 hover:bg-gray-50'}`}>
                         <div>{d}</div>
-                        <div className="text-[10px] leading-none h-3">{unit === 'FULL' ? '종일' : unit === 'AM' ? '오전' : unit === 'PM' ? '오후' : ''}</div>
+                        <div className="text-[10px] leading-none h-3">{isHol ? '공휴일' : unit === 'FULL' ? '종일' : unit === 'AM' ? '오전' : unit === 'PM' ? '오후' : ''}</div>
                       </button>
                     )
                   })}
diff --git a/lib/leave/planValidation.ts b/lib/leave/planValidation.ts
index 8aac7b2..a466060 100644
--- a/lib/leave/planValidation.ts
+++ b/lib/leave/planValidation.ts
@@ -2,8 +2,8 @@
 // 직원 연차 사용계획 검증 (순수 함수 — 서버 API와 화면 공용)
 //
 // 규칙
-// - 날짜는 오늘(KST) 이후(오늘 포함)이고 {leaveYear}-12-31 이하
-// - 토·일 불가
+// - 날짜는 오늘(KST) 다음 날부터 {leaveYear}-12-31 이하 (오늘 불가)
+// - 토·일, 공휴일 불가
 // - 같은 직원의 기존 leave_requests 날짜와 중복 불가
 // - 계획 안에서 같은 날짜 중복 불가
 // - 합계(FULL=1, AM/PM=0.5)는 현재 잔여일 이하. 일부 일수만 제출해도 허용 (최소 1건)
@@ -55,6 +55,7 @@ export function validatePlan(
     leaveYear: number
     remainingDays: number    // 현재 잔여일 (서버에서 다시 계산한 값)
     existingDates: Set<string> // 같은 직원의 기존 leave_requests.leave_date
+    isHoliday: (ymd: string) => boolean // 공휴일 판정 (서버: promoServer.loadHolidayChecker)
   },
 ): string[] {
   const errors: string[] = []
@@ -62,9 +63,10 @@ export function validatePlan(
   const seen = new Set<string>()
   if (plan.length === 0) errors.push('사용 날짜를 1개 이상 선택해 주세요.')
   for (const p of plan) {
-    if (p.date < ctx.today) errors.push(`${p.date}: 오늘(${ctx.today}) 이전 날짜는 선택할 수 없습니다.`)
+    if (p.date <= ctx.today) errors.push(`${p.date}: 오늘 이후 날짜만 선택할 수 있습니다.`)
     if (p.date > yearEnd) errors.push(`${p.date}: 사용 기한(${yearEnd})을 넘었습니다.`)
     if (isWeekendYMD(p.date)) errors.push(`${p.date}: 토·일은 선택할 수 없습니다.`)
+    else if (ctx.isHoliday(p.date)) errors.push(`${p.date}: 공휴일은 선택할 수 없습니다.`)
     if (ctx.existingDates.has(p.date)) errors.push(`${p.date}: 이미 등록된 휴가가 있는 날짜입니다.`)
     if (seen.has(p.date)) errors.push(`${p.date}: 같은 날짜가 중복되었습니다.`)
     seen.add(p.date)
```
