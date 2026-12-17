# 연차 사용촉진 기능 — 4단계 보고 (2차 사용일 지정 통보, 근로기준법 제61조 제1항 제2호)

- 작성일: 2026-12-15 (KST)
- 하지 않은 것: DB 조회·실행, 실제 메일 발송, commit/push, service_role PostgREST 직접 호출.
- 범위 밖이라 구현하지 않은 것: 지정일 출근 알림, 노무수령 거부 기록, leave_requests 자동 생성, 연말 정산.
- 1차 발송, PIN 확인, 사용계획 제출, 종이 교부의 1차 동작은 바꾸지 않았습니다. `stage === 2`인 경우의 분기만 추가했습니다.
- 검증: `.next` 삭제 후 `npx tsc --noEmit`와 `npx next build` 모두 통과.

---

## ⚠️ 테스트 시나리오(F-4)는 2026년으로는 실행할 수 없습니다

- 조대성 님 test 1차 기준으로 계산하면 **미지정 일수는 14일**입니다(아래 B 예시 1).
- 그런데 2차 지정일은 **내일(12/16)부터 12/31까지의 평일 중 공휴일과 직원 계획일을 뺀 날**만 고를 수 있고, 같은 날짜에 종일과 반차를 겹쳐 지정할 수도 없습니다.

| 구분 | 날짜 | 일수 |
|---|---|---|
| 12/16 ~ 12/31 평일 | 16, 17, 18, 21, 22, 23, 24, 25, 28, 29, 30, 31 | 12 |
| − 공휴일(성탄절) | 25 | −1 |
| − 직원 계획일 | 22 | −1 |
| **지정 가능 일수** | 16, 17, 18, 21, 23, 24, 28, 29, 30, 31 | **10** |

- 날짜를 모두 종일로 지정해도 최대 10일이라, "합계 = 미지정 14일" 조건을 만족할 수 없습니다. 이 결과는 순수 함수 실행으로 확인했습니다.
- 직원이 계획을 더 제출해도 해결되지 않습니다. 직원이 k일을 계획하면 미지정은 15 − k일로 줄지만, 회사가 고를 수 있는 날짜도 11 − k개로 함께 줄어 **항상 4일이 부족**합니다.
- **계산식은 바꾸지 않았습니다.**

### 테스트 대안 (추천순)

1. **【추천】 2027년 연도로 테스트합니다. 코드와 데이터 변경이 필요 없습니다.**
   - 관리자 탭에서 연도를 **2027년**으로 바꾸고 🧪 테스트 발송으로 조대성 님 2027년 1차를 보냅니다. test 모드는 기간 제한이 없습니다.
   - 2027년 부여일: leave_balance 2027 행이 없으면 `calcCompanyLeaveDays('2024-03-01', 2027, null)` = 15일입니다. 2027년 휴가 신청이 없으면 잔여도 15일입니다.
   - 링크에서 PIN으로 수령 확인하고, 계획을 1~2일 제출합니다. 2027년 날짜는 오늘 이후라 선택할 수 있습니다.
   - 같은 2027년 화면의 테스트 기록에서 **[2차 테스트 발송]**을 누릅니다. 2027년 1~2월 평일만으로도 13~14일을 충분히 지정할 수 있습니다.
   - test 2차는 회신 기한 경과와 10/31 조건을 적용하지 않으므로 바로 발송할 수 있습니다.
2. 2026년 test 1차에 계획을 다시 제출해 미지정을 10일 이하로 만드는 방법은 위 계산대로 **불가능**합니다.
3. 과거 날짜(1~11월)에 테스트용 leave_requests를 넣어 잔여일을 줄이는 방법은 실제 연차 사용 기록을 오염시키므로 **권하지 않습니다.**

---

## A. DB 변경 SQL 초안 (실행하지 않음)

파일: **`supabase/migrations_draft/leave_promotion_step4.sql`**

- `leave_promotion_notices`에 컬럼을 추가합니다.
  - `designated_plan jsonb`
  - `designated_days numeric`
  - `stage1_notice_id uuid references leave_promotion_notices(id)` (+ 인덱스)
  - `unassigned_days numeric`
- 기존 `designated_dates date[]`는 컬럼 변경 없이, 발송 API가 `designated_plan`의 날짜만 함께 저장합니다.
- **권한·정책은 바꾸지 않습니다.** 새 컬럼은 테이블 단위 GRANT를 그대로 따릅니다(authenticated는 SELECT와 ADMIN RLS, service_role은 SELECT·INSERT·UPDATE, DELETE 없음).
- 적용 후 확인 쿼리:
  ```sql
  select column_name, data_type from information_schema.columns
  where table_schema = 'public' and table_name = 'leave_promotion_notices'
    and column_name in ('designated_plan', 'designated_days', 'stage1_notice_id', 'unassigned_days', 'designated_dates');

  select grantee, privilege_type from information_schema.role_table_grants
  where table_schema = 'public' and table_name = 'leave_promotion_notices' order by grantee, privilege_type;
  -- 기대: authenticated=SELECT, service_role=INSERT/SELECT/UPDATE, anon 없음, DELETE 없음

  select policyname, cmd, roles from pg_policies
  where schemaname = 'public' and tablename = 'leave_promotion_notices';
  -- 기대: leave_promotion_notices_admin_select (SELECT, authenticated) 1개
  ```

## B. 미지정 일수 계산 (`lib/leave/stage2.ts`, 서버·화면 공용)

### 1차 통보 체인
- 같은 직원·연도·**mode**의 1차 통보 중 최초 통보(`parent_notice_id IS NULL`)와 그 재발송들(`parent_notice_id = 최초 id`)을 하나의 체인으로 봅니다(`pickChain`, `chainRootId`).
- 도달과 회신 기한은 체인에서 **가장 먼저 도달한 행** 기준입니다(`earliestReceived`).
- 2차의 `stage1_notice_id`에는 그 도달 행의 id를 저장합니다. 체인에 연결된 2차 목록은 `stage1_notice_id IN (체인 id들)`로 찾습니다.
- 1차 촉구일은 체인에서 **가장 먼저 발송 성공한 행의 발송일(KST)**입니다. 발송 성공 행이 없으면 도달일을 씁니다.

### 계산식
```
직원 지정 일수 = Σ (체인 최신 사용계획 항목 중, 날짜 > 오늘(KST) 이고 같은 날짜의 leave_requests 가 없는 항목)
                 FULL = 1, AM/PM = 0.5
미지정 일수   = max(0, 현재 잔여일 − 직원 지정 일수)
현재 잔여일   = lib/leave/calcRemaining.ts (total_granted − leave_requests 가중합계, status 필터 없음)
```

### 예시
1. **조대성 님 test 1차:** 잔여 15일, 최신 계획 12/22 종일 → 직원 지정 1일 → **미지정 14일**(실행 확인).
2. **판단이 애매한 경우를 모은 예:** 잔여 5일, 오늘 12/15, 계획 = 12/10 종일, 12/15 오전, 12/17 종일(이미 leave_requests 있음), 12/18 오후.
   - 12/10: 지난 날짜라 제외(`today_or_past`)
   - 12/15: 오늘이라 제외(`today_or_past`)
   - 12/17: 이미 휴가 신청됨이라 제외(`already_requested`)
   - 12/18 오후만 인정 → 직원 지정 0.5일 → **미지정 4.5일**(실행 확인)

### 판단이 애매한 경우의 처리
| 경우 | 처리 | 이유 |
|---|---|---|
| 계획 날짜가 지났는데 실제로 쓰지 않음(leave_requests 없음) | 직원 지정에서 **제외** → 미지정으로 돌아가 회사가 지정할 대상이 됨 | 사용되지 않은 계획은 보장되지 않은 연차이고, 잔여일에도 그대로 남아 있음 |
| 계획 날짜가 오늘 | **제외** | 3단계에서 정한 "오늘 이후 날짜만"(오늘 제외) 규칙과 맞춤. 오늘 실제로 쉬었다면 leave_requests로 이미 잔여에서 빠져 있음 |
| 계획 날짜에 leave_requests가 이미 있음 | **제외** | 이미 "사용"으로 잔여일에서 빠졌으므로, 직원 지정에서도 빼야 이중 차감이 되지 않음 |
| 계획은 종일인데 실제 신청은 반차 | 날짜 기준으로 **항목 전체 제외** | 신청된 0.5일은 잔여에서 이미 빠졌고, 나머지 0.5일은 미지정에 남음(회사 지정 대상) |
| 계획을 여러 번 제출 | 체인 전체 replies 중 **가장 최근 제출**만 씀 | 3단계와 같은 규칙 |
| 직원 계획 합계가 잔여보다 큼(제출 뒤 다른 휴가로 잔여가 줄어든 경우) | `max(0, …)`으로 미지정 0 → 2차 불가("미지정 연차가 없습니다") | 지시서 계산식 그대로 |

## C. 서버 API

### C-1. `POST /api/leave-promotion/send-stage2` (새 파일, requireAdmin)
- **입력:** `{ stage1_notice_id, plan }`. mode는 1차 통보의 mode를 따릅니다. test는 1차의 `email_to`로만 발송합니다.
- **발송 가능 조건(`stage2Blockers`, 화면 버튼과 같은 함수):**
  - 공통: 체인에 발송 성공(sent)한 1차가 있음, 체인이 도달됨, 같은 mode의 2차가 이미 sent가 아님, 미지정 일수 > 0
  - legal만: 오늘 > 1차 회신 기한, 오늘 ≤ `{연도}-10-31`, 재직, `leave_exempt=false`, 이메일 있음
  - **test는 날짜 조건(기한 경과, 10/31)뿐 아니라 재직·제외·이메일 조건도 건너뜁니다.** 지시서는 날짜 조건만 명시했지만, 테스트 대상인 조대성 님이 `leave_exempt=true`라서 제외 조건을 적용하면 지시서의 테스트 절차를 실행할 수 없습니다. 받는 메일은 1차의 `email_to`를 쓰므로 직원 이메일과도 관계없습니다.
- **지정안 검증(공통):**
  - `validatePlan`(3단계 공용): 내일 ~ 연도 말, 토·일·공휴일 불가, 기존 leave_requests 날짜와 중복 불가, 같은 날짜 중복 불가.
  - `validateStage2Extra`(새 함수): 직원 사용계획 날짜와 중복 불가, **합계 = 미지정 일수(정확히 일치)**.
  - 공휴일은 `loadHolidayChecker(오늘, 연도 말)`로 판정합니다.
- **재발송:** 같은 체인의 이전 2차가 failed나 pending이면, 새 행을 최초 2차의 `parent_notice_id`로 연결합니다. 이미 sent인 2차가 있으면 거부합니다(400).
- **처리 순서:** insert(stage=2, pending, `remaining_days`, `unassigned_days`, `designated_plan`, `designated_days`, `designated_dates`, `stage1_notice_id`, `parent_notice_id`) → Resend 발송(3단계 `sendResendEmail`) → sent 또는 failed로 update. **`reply_deadline`은 계산하지 않습니다.**

### C-2. `GET /api/leave-promotion/holidays?from=&to=` (새 파일, requireAdmin)
- `loadHolidayChecker` 결과를 날짜별로 판정해 `{ holidays: string[], source }`를 반환합니다.
- 형식 검증을 하고, 조회 기간은 400일 이내로 제한합니다.

### C-3. 종이 교부 `/api/leave-promotion/paper` (기존 파일, 최소 수정)
- 기존 코드는 stage 구분 없이 `markReceivedIfEmpty`를 호출해 2차에도 회신 기한을 계산했습니다.
- **`stage === 2`이면 `markReceivedOnlyIfEmpty`를 호출해 도달만 기록하도록 분기를 추가했습니다.** 1차 동작은 그대로입니다.

### C-4. 공개 API
- **`/confirm`(기존, 최소 수정):** paper와 같은 분기를 추가해, 2차는 도달만 기록하고 회신 기한은 계산하지 않습니다. PIN 확인과 차단은 그대로입니다.
- **`GET /api/leave-notice/[token]`(기존, 추가만):** `stage === 2`이면 해당 통보의 `designated_plan`과 `designated_days`를 조회해 `designated` 필드로 돌려줍니다. 1차는 `designated: null`이고 나머지 필드는 그대로입니다.
- **`/reply`: 수정하지 않았습니다.** 3단계 코드에 이미 `notice.stage !== 1`이면 400("사용계획을 제출할 수 없는 통보입니다.")을 돌려주는 처리가 있습니다.

## D. 2차 메일 문구 (`lib/leave/promotionTemplate.ts`의 `buildStage2Email` 재작성)
- 제목과 본문은 지시서 문구 그대로이고 `{…}` 자리만 치환합니다.
- 사용일 줄 형식은 `YYYY-MM-DD (요일) · 종일/오전 반차/오후 반차`입니다.
- 담당자와 연락처는 1차와 같은 `contactLines`를 써서 환경변수가 비어 있으면 생략합니다.
- 실행 확인한 출력 예시는 F-1에 있습니다.
- `planValidation.ts`를 import하면 순환 참조(promotionTemplate → planValidation → replyDeadline → promotionTemplate)가 생깁니다. 그래서 단위 표기(`UNIT_TEXT`)와 `DesignatedItem` 타입은 템플릿 파일 안에 따로 정의했습니다. 값은 `PlanUnit`과 같습니다.

## E. 화면

### E-1. 직원 확인 페이지 (`LeaveNoticeClient.tsx`, 추가만)
- `stage === 2`이면 "회사 지정 연차 사용일 (n일)" 목록(날짜, 요일, 단위)을 보여 줍니다.
- 사용계획 제출 영역은 원래 `stage === 1`에서만 나오도록 되어 있어 2차에서는 나오지 않습니다.
- 2차에서는 "회신 기한" 줄을 숨깁니다. 2차는 회신 기한이 없는데 "수령 확인 후 계산됩니다"라고 잘못 안내하지 않기 위해서입니다.
- 수령 확인(PIN), 인쇄, 테스트 배너는 그대로입니다.

### E-2. 관리자 탭 (`LeavePromotionTab.tsx`)
- **법정 표:**
  - **미지정** 열은 B의 계산값입니다. 1차가 없으면 "-"이고, 마우스를 올리면 "잔여 − 직원 지정"이 보입니다.
  - **2차 발송** 열에 지정 일수와 최근 발송 실패를 표시합니다.
  - **2차 확인** 열에 도달 방법(확인/종이)과 도달일, 또는 "미도달"을 표시합니다.
  - **[2차 지정]** 버튼은 `stage2Blockers`가 비어 있을 때만 활성화됩니다. 비활성이면 "2차 불가: 사유"를 표시합니다.
  - **[2차 종이 교부]**는 2차가 발송되었지만 도달되지 않았을 때 나타납니다. **[2차 본문 인쇄]**도 추가했습니다.
  - 기존 "2차 미리보기"(예시 날짜 1개) 버튼과 함수는 실제 지정 창으로 대체되어 **삭제**했습니다.
- **2차 지정 창(`Stage2Dialog`, 법정과 테스트 공용):**
  - 잔여, 직원 지정, 미지정, 선택 합계를 표시합니다. 직원 계획 중 반영되지 않은 날짜는 사유와 함께 보여 줍니다.
  - 달력은 내일이 속한 달부터 연도 12월까지입니다. 날짜를 누를 때마다 종일 → 오전 → 오후 → 해제 순으로 바뀝니다.
  - **오늘·지난 날짜, 토·일, 공휴일, 기존 휴가, 직원 계획 날짜는 선택할 수 없습니다.** 공휴일·기존 휴가·직원 계획 칸에는 사유를 적습니다.
  - 공휴일 목록은 `/api/leave-promotion/holidays`에서 받습니다.
  - **합계가 미지정 일수와 같아야 [미리보기]가 활성화되고, 미리보기를 본 뒤에야 [발송]이 활성화됩니다.** 법정 발송은 확인 체크도 필요합니다. 날짜를 바꾸면 미리보기를 다시 봐야 합니다.
  - 발송 전에 화면에서 `validatePlan`과 `validateStage2Extra`로 먼저 검증합니다. 최종 검증은 서버에서 합니다.
- **테스트 기록:**
  - "단계"(1차/2차)와 "미지정" 열을 추가했습니다. 2차 행의 계획 칸에는 "지정 n"을 표시합니다.
  - 도달된 test 1차 행에 **[2차 테스트 발송]**이 나타나며, 같은 창을 쓰고 받는 메일은 1차와 같습니다. 이미 2차가 sent면 숨깁니다.
  - 2차 행에도 종이 교부 등록과 본문 인쇄가 동작합니다. **[대리 등록]**은 1차 행에만 나오도록 했습니다.
- 종이 교부 창의 설명 문구는 2차이면 "(2차는 회신 기한 없음)"으로 나옵니다.

## F. 검증

### F-1. 빌드와 순수 함수 확인
- `.next` 삭제 후 `npx tsc --noEmit`: **통과** (exit 0)
- `npx next build`: **통과** (exit 0). 새 라우트 `/api/leave-promotion/send-stage2`와 `/api/leave-promotion/holidays`가 생성되었습니다.
- DB 없이 jiti로 순수 함수를 실행한 결과:
  - 조대성 님 미지정: **14일**(직원 지정 1일)
  - 애매한 사례: 미지정 4.5일(제외 3건의 사유 확인)
  - 12월 지정 가능 평일: **10일**(16, 17, 18, 21, 23, 24, 28, 29, 30, 31)
  - `stage2Blockers`
    - legal 미경과 사례: "회신 기한 미경과", "10/31 경과", "leave_exempt" 3건
    - **test 사례(같은 조건): 0건**
  - `validateStage2Extra`: 직원 계획 날짜 중복과 합계 불일치를 모두 잡음
  - `validatePlan`: 12/25를 공휴일 오류로 잡음
  - 체인: 재발송 행이 최초 통보 체인에 묶이고, 가장 먼저 도달한 행을 고름
  - 템플릿 출력(2027년 예시):
    ```
    [연차 사용일 지정 통보] 조대성님 2027년 미사용 연차 1.5일
    ■ 회사 지정 연차 사용일
    2027-01-04 (월) · 종일
    2027-01-05 (화) · 오후 반차
    합계: 1.5일
    (말미) 주식회사 보누스메이트 — 담당자·연락처 줄은 LEAVE_PROMO_CONTACT_* 환경변수가 비어 있으면 출력되지 않음
    ```

### F-2. 파일

**새 파일**
- `lib/leave/stage2.ts` — 체인, 미지정 계산, 발송 가능 조건, 2차 지정 검증(순수 함수)
- `lib/leave/stage2Server.ts` — 1차 체인 조회, 2차 도달 기록(서버 전용). `promoServer.ts`를 고치지 않으려고 새 파일로 분리했습니다.
- `app/api/leave-promotion/send-stage2/route.ts`
- `app/api/leave-promotion/holidays/route.ts`
- `supabase/migrations_draft/leave_promotion_step4.sql`
- `report_leave_promotion_step4.md` (이 보고서)

**수정한 기존 파일**
```
 app/admin/hr/LeavePromotionTab.tsx             | 412 +++++++++++++++++++++++--
 app/api/leave-notice/[token]/confirm/route.ts  |   6 +-
 app/api/leave-notice/[token]/route.ts          |  13 +
 app/api/leave-promotion/paper/route.ts         |   6 +-
 app/leave-notice/[token]/LeaveNoticeClient.tsx |  17 +
 lib/leave/promotionTemplate.ts                 |  46 ++-
 6 files changed, 467 insertions(+), 33 deletions(-)
```

### F-3. 기존 파일 줄 단위 영향 분석 (모두 str_replace로 수정, diff 전체는 부록)

**`lib/leave/promotionTemplate.ts`** (1건)
- `buildStage2Email` 본문 전체를 교체했습니다. 인자를 `{name, year, designatedDates}`에서 `{name, year, stage1Date, remainingDays, employeeDesignatedDays, designatedDays, plan, confirmUrl?, contact?}`로 바꿨습니다.
- `DesignatedItem` 타입과 `UNIT_TEXT`를 추가했습니다.
- 이 함수를 쓰는 곳은 send-stage2(새 파일)와 탭의 `Stage2Dialog`뿐입니다. 탭의 기존 호출(`openStage2Preview`)은 삭제했습니다.
- `buildStage1Email`은 바뀌지 않았습니다.

**`app/api/leave-promotion/paper/route.ts`** (2건)

| 줄 | 변경 | 영향 |
|---|---|---|
| 11 | `markReceivedOnlyIfEmpty` import 추가 | 없음 |
| 72~75 (분기 73~75) | `notice.stage === 2`이면 도달만 기록, 아니면 기존 `markReceivedIfEmpty` | **1차는 이전과 같습니다.** 2차는 `reply_deadline`과 `holiday_source`가 null로 응답됩니다 |

**`app/api/leave-notice/[token]/confirm/route.ts`** (2건)

| 줄 | 변경 | 영향 |
|---|---|---|
| 12 | import 추가 | 없음 |
| 59~62 (분기 60~62) | 같은 stage 분기 | **1차는 이전과 같습니다.** 2차는 confirmed_at과 도달을 기록하고, 회신 기한은 null입니다 |

**`app/api/leave-notice/[token]/route.ts`** (2건, 추가만)

| 줄 | 변경 | 영향 |
|---|---|---|
| 47~57 (조건 49줄) | `stage === 2`일 때만 `designated_plan`과 `designated_days`를 조회 | 1차는 추가 조회가 없습니다 |
| 응답 | `designated` 필드 추가 | 기존 필드는 그대로입니다 |

**`app/leave-notice/[token]/LeaveNoticeClient.tsx`** (4건, 추가와 조건 감싸기)
- `designated` 상태를 추가하고 load에서 채웁니다.
- "회신 기한" 줄을 `stage === 1`일 때만 보이도록 감쌌습니다. 1차 화면은 그대로입니다.
- "회사 지정 연차 사용일" 섹션을 추가했습니다(stage 2에서만).

**`app/admin/hr/LeavePromotionTab.tsx`** (str_replace 21건, 끝부분에 `Stage2Dialog` 추가)
- **import:** `parsePlan`, `stage2.ts` 함수들, `isWeekendYMD`를 추가했습니다.
- **타입:** `NoticeRow`에 `stage1_notice_id`와 `designated_days`, `ReplyRow`에 `plan`, `TargetRow`에 `stage2`를 추가했습니다. `Stage2Info`와 `Stage2Modal` 타입도 추가했습니다.
- **조회:**
  - leave_requests select에 `leave_date`를 추가했습니다. 직원별 기존 휴가 날짜를 만들 때 쓰며, used 계산은 그대로입니다.
  - notices select에 `stage1_notice_id`와 `designated_days`를 추가했습니다(**step4 SQL 적용 전에는 이 조회가 실패**해 통보 기록 영역이 "-"로 표시됩니다. 3단계와 같은 안전 처리).
  - replies select에 `plan`을 추가했습니다.
- **계산:** `buildStage2Info()`가 체인마다 미지정 일수, 발송 가능 조건, 최신 2차를 계산합니다.
  - 법정 표의 각 행은 legal 1차 체인 1개를 씁니다. 발송 API가 모든 재발송을 최초 통보에 연결하기 때문입니다.
  - 테스트 기록은 test 1차 체인별로 따로 계산합니다.
  - 잔여일은 모든 직원에 대해 같은 식으로 계산합니다(`remainingOf`). 테스트에는 leave_exempt 직원도 포함되기 때문입니다.
- **표:**
  - 미지정 열의 계산식이 바뀌었습니다. 이전은 `잔여 − 최신 계획 일수`, 이제는 B 계산식입니다.
  - 2차 발송·확인 열에 표시가 늘었습니다.
  - 작업 버튼 3종을 추가했고 "2차 미리보기"를 삭제했습니다.
- **변경 없음:** 1차 발송·재발송·종이 교부·대리 등록·테스트 발송·1차 미리보기 버튼의 조건과 동작은 그대로입니다. 테스트 기록의 [대리 등록]만 1차 행으로 제한했습니다(2차 행에서는 reply API가 어차피 400을 반환함).
- **사용하지 않게 된 것:** `exampleDate` 변수를 삭제했습니다. `addDaysYMD` import는 `ReplyDialog`와 `Stage2Dialog`에서 계속 씁니다.

### F-4. SQL 초안 경로
- `supabase/migrations_draft/leave_promotion_step4.sql` (step3 적용 후 실행)

### F-5. 테스트 절차 (step4 SQL 적용과 배포 후 실행, 이번에는 실행하지 않음)
> 지시서의 2026년 시나리오는 위 ⚠️ 항목 때문에 끝까지 진행할 수 없습니다. 1~3번은 2026년으로 계산과 차단을 확인하고, 4번부터는 **2027년 대안**으로 진행하는 절차입니다.

1. **미지정 계산 확인(2026):** 관리자 탭 2026년 → 🧪 테스트 기록에서 조대성 님 test 1차(12:40 발송, 최신 계획 12/22 1일) 행의 **미지정이 14**인지 확인합니다(마우스 오버: "잔여 15 − 직원 지정 1").
2. **선택 차단 확인(2026):** [2차 테스트 발송] 창을 엽니다.
   - 12/25는 "공휴일", 12/22는 "직원 계획", 주말과 12/15 이전은 회색으로 선택할 수 없어야 합니다.
   - 10일을 모두 종일로 선택해도 합계 10 ≠ 14이므로 [미리보기]와 [발송]이 비활성이어야 합니다. **이것이 2026년에 발송할 수 없다는 확인입니다.**
3. (선택) 서버 검증 확인: 같은 내용을 API로 직접 보내면 "지정 합계 10일이 미지정 일수 14일과 같아야 합니다."로 400이 나와야 합니다.
4. **2027 대안 준비:** 연도를 2027년으로 바꾸고, [+ 직원 선택해 테스트 발송]에서 조대성 님과 관리자 메일을 골라 test 1차를 발송합니다. 링크에서 PIN으로 수령 확인하고, 계획을 1일(예: 2027-01-06 종일) 제출합니다.
5. **2차 테스트 발송(2027):** 테스트 기록의 그 1차 행에서 미지정이 14인지 확인합니다. [2차 테스트 발송]에서 2027-01-04부터 평일 14일을 고릅니다. 1/6은 "직원 계획"이라 선택할 수 없어야 하고, 달력에 "공휴일"로 표시되는 날(2027-01-01 신정, 2월 설 연휴 등; 정확한 날짜는 holidays API 응답 기준)도 선택할 수 없어야 합니다. 합계 14가 되면 [미리보기]를 보고 [2차 테스트 발송]을 누릅니다.
6. **메일 수신:** 제목이 `[테스트] [연차 사용일 지정 통보] 조대성님 2027년 미사용 연차 14일`인지, 현황 숫자(잔여 15 / 직원 지정 1 / 회사 지정 14), 날짜·요일·단위 목록, "합계: 14일", 수령 확인 링크가 있는지 봅니다.
7. **PIN 수령 확인:** 링크를 열어 "회사 지정 연차 사용일 (14일)" 목록이 보이는지, 사용계획 제출 영역과 회신 기한 줄이 **없는지** 확인합니다. PIN을 입력하면 "수령 확인되었습니다"가 떠야 합니다.
8. **관리자 탭 반영:** 테스트 기록에 2차 행(단계 "2차", 계획/지정 "지정 14", 도달 "확인")이 생기고, 1차 행의 [2차 테스트 발송]이 사라지는지 확인합니다.
9. (선택) 2차 종이 교부: test 2차를 하나 더 만들 수는 없으므로(이미 sent), 2027년 test 1차를 새로 보내 위 과정을 반복한 뒤 PIN 확인 전에 2차 행에서 [종이 교부 등록]을 합니다. `reply_deadline`이 null로 남는지 확인합니다.

**DB 확인 쿼리(KST):**
```sql
select n.id, e.name, n.stage, n.mode, n.leave_year, n.send_status,
       n.sent_at at time zone 'Asia/Seoul' as sent_kst,
       n.received_at at time zone 'Asia/Seoul' as received_kst, n.received_via,
       n.reply_deadline, n.remaining_days, n.unassigned_days, n.designated_days,
       n.designated_dates, n.designated_plan, n.stage1_notice_id, n.parent_notice_id
from public.leave_promotion_notices n join public.employees e on e.id = n.employee_id
where n.stage = 2 order by n.created_at desc;
-- 기대: reply_deadline IS NULL, designated_days = unassigned_days, designated_dates = designated_plan 의 날짜
```

---

## 부록: 수정한 기존 파일 diff 전체

```diff
diff --git a/app/admin/hr/LeavePromotionTab.tsx b/app/admin/hr/LeavePromotionTab.tsx
index 3273207..6ef69b0 100644
--- a/app/admin/hr/LeavePromotionTab.tsx
+++ b/app/admin/hr/LeavePromotionTab.tsx
@@ -20,7 +20,18 @@ import {
   buildStage2Email,
   type PromotionEmail,
 } from '@/lib/leave/promotionTemplate'
-import { sumPlanDays, validatePlan, type PlanItem, type PlanUnit } from '@/lib/leave/planValidation'
+import { parsePlan, sumPlanDays, validatePlan, type PlanItem, type PlanUnit } from '@/lib/leave/planValidation'
+import {
+  chainRootId,
+  computeUnassigned,
+  earliestReceived,
+  earliestSent,
+  pickChain,
+  stage2Blockers,
+  validateStage2Extra,
+  type UnassignedResult,
+} from '@/lib/leave/stage2'
+import { isWeekendYMD } from '@/lib/leave/replyDeadline'
 
 type EmployeeRow = {
   id: string
@@ -51,12 +62,15 @@ type NoticeRow = {
   email_subject: string
   email_body: string
   created_at: string | null
+  stage1_notice_id: string | null   // 2차: 근거 1차 통보
+  designated_days: number | null    // 2차: 지정 합계
 }
 
 type ReplyRow = {
   id: string
   notice_id: string
   employee_id: string
+  plan: unknown
   plan_days: number
   submitted_at: string | null
   submitted_via: 'link' | 'admin_entry' | null
@@ -75,6 +89,23 @@ type TargetRow = {
   planDays: number | null
   stage2Sent: string | null
   stage2Confirmed: string | null
+  stage2: Stage2Info | null       // legal 1차 체인 기준 2차 정보 (1차 통보가 없으면 null)
+}
+
+// 1차 통보 체인 하나에 대한 2차 지정 정보 (lib/leave/stage2.ts 계산, 서버 send-stage2 와 같은 규칙)
+type Stage2Info = {
+  mode: 'legal' | 'test'
+  employeeId: string
+  employeeName: string
+  stage1Notice: NoticeRow            // 근거 1차 통보(체인에서 가장 먼저 도달한 행, 없으면 최신 행)
+  stage1Date: string | null          // 1차 촉구일(체인 최초 발송일, KST)
+  remaining: number
+  un: UnassignedResult
+  employeePlanDates: Set<string>
+  existingDates: Set<string>
+  blockers: string[]
+  latestStage2: NoticeRow | null
+  emailTo: string
 }
 
 type Phase = { label: string; className: string }
@@ -125,6 +156,7 @@ function openPrintWindow(n: NoticeRow) {
 type SendModal = { kind: 'legal'; row: TargetRow } | { kind: 'test'; employeeId: string }
 type PaperModal = { notice: NoticeRow; employeeName: string }
 type ReplyModal = { notice: NoticeRow; employeeName: string; remaining: number }
+type Stage2Modal = { info: Stage2Info }
 
 export default function LeavePromotionTab() {
   const supabase = useMemo(() => createClient(), [])
@@ -136,6 +168,7 @@ export default function LeavePromotionTab() {
   const [rows, setRows] = useState<TargetRow[]>([])
   const [testNotices, setTestNotices] = useState<NoticeRow[]>([])
   const [repliesByNotice, setRepliesByNotice] = useState<Record<string, ReplyRow>>({})
+  const [testStage2ByNotice, setTestStage2ByNotice] = useState<Record<string, Stage2Info>>({}) // test 1차 id → 2차 정보
   const [loading, setLoading] = useState(true)
   const [error, setError] = useState('')
   const [noticeError, setNoticeError] = useState('')
@@ -148,6 +181,7 @@ export default function LeavePromotionTab() {
   const [sendModal, setSendModal] = useState<SendModal | null>(null)
   const [paperModal, setPaperModal] = useState<PaperModal | null>(null)
   const [replyModal, setReplyModal] = useState<ReplyModal | null>(null)
+  const [stage2Modal, setStage2Modal] = useState<Stage2Modal | null>(null)
 
   const years = [thisYear + 1, thisYear, thisYear - 1]
   const reload = useCallback(() => setReloadKey((k) => k + 1), [])
@@ -178,16 +212,31 @@ export default function LeavePromotionTab() {
 
       const { data: reqData, error: reqErr } = await supabase
         .from('leave_requests')
-        .select('employee_id, user_id, leave_type')
+        .select('employee_id, user_id, leave_type, leave_date')
         .gte('leave_date', `${year}-01-01`)
         .lte('leave_date', `${year}-12-31`)
       if (reqErr) { if (active) { setError(reqErr.message); setLoading(false) } return }
       const usedMap = computeUsedMap(reqData || [], emps)
 
+      // 직원별 기존 휴가 날짜 (computeUsedMap 과 같은 매핑: employee_id 우선, null 이면 user_id → auth_user_id)
+      const authToEmp: Record<string, string> = {}
+      for (const e of emps) if (e.auth_user_id) authToEmp[e.auth_user_id] = e.id
+      const existingByEmp: Record<string, Set<string>> = {}
+      for (const r of (reqData || [])) {
+        const eid = r.employee_id ?? (r.user_id ? authToEmp[r.user_id] : undefined)
+        if (!eid || !r.leave_date) continue
+        ;(existingByEmp[eid] ??= new Set()).add(String(r.leave_date))
+      }
+      // 모든 직원의 잔여일 (테스트는 leave_exempt 직원도 대상이 될 수 있음)
+      const remainingOf = (e: EmployeeRow) => {
+        const granted = grantedMap[e.id] ?? calcCompanyLeaveDays(e.hire_date, year, e.leave_career_start_year)
+        return computeRemaining(granted, usedMap[e.id] ?? 0)
+      }
+
       // 촉진 통보 기록 (테이블 미생성 등 오류 시 표는 그대로, 기록 칸만 "-")
       const { data: noticeData, error: nErr } = await supabase
         .from('leave_promotion_notices')
-        .select('id, employee_id, stage, mode, sent_at, send_status, send_error, confirmed_at, received_at, received_via, reply_deadline, paper_delivered_at, parent_notice_id, email_to, email_subject, email_body, created_at')
+        .select('id, employee_id, stage, mode, sent_at, send_status, send_error, confirmed_at, received_at, received_via, reply_deadline, paper_delivered_at, parent_notice_id, email_to, email_subject, email_body, created_at, stage1_notice_id, designated_days')
         .eq('leave_year', year)
         .order('created_at', { ascending: false })
       const notices = (nErr ? [] : (noticeData || [])) as NoticeRow[]
@@ -197,7 +246,7 @@ export default function LeavePromotionTab() {
       if (notices.length > 0) {
         const { data: repData, error: rErr } = await supabase
           .from('leave_promotion_replies')
-          .select('id, notice_id, employee_id, plan_days, submitted_at, submitted_via')
+          .select('id, notice_id, employee_id, plan, plan_days, submitted_at, submitted_via')
           .in('notice_id', notices.map((n) => n.id))
           .order('submitted_at', { ascending: false })
         if (rErr) rErrMsg = rErr.message
@@ -206,6 +255,62 @@ export default function LeavePromotionTab() {
         for (const r of (repData || []) as ReplyRow[]) if (!replyMap[r.notice_id]) replyMap[r.notice_id] = { ...r, plan_days: Number(r.plan_days) }
       }
 
+      // 1차 통보 체인 → 2차 지정 정보
+      const empById: Record<string, EmployeeRow> = {}
+      for (const e of emps) empById[e.id] = e
+      function buildStage2Info(chain: NoticeRow[], mode: 'legal' | 'test'): Stage2Info | null {
+        if (chain.length === 0) return null
+        const e = empById[chain[0].employee_id]
+        if (!e) return null
+        const ids = new Set(chain.map((c) => c.id))
+        const replies = chain.map((c) => replyMap[c.id]).filter(Boolean) as ReplyRow[]
+        replies.sort((a, b) => (b.submitted_at ?? '').localeCompare(a.submitted_at ?? ''))
+        const latestPlan = replies[0] ? (parsePlan(replies[0].plan) ?? []) : null
+        const existingDates = existingByEmp[e.id] ?? new Set<string>()
+        const remaining = remainingOf(e)
+        const un = computeUnassigned({ remaining, latestPlan, today, existingDates })
+        const received = earliestReceived(chain)
+        const firstSent = earliestSent(chain)
+        const s2 = notices.filter((n) => n.stage === 2 && n.mode === mode && n.stage1_notice_id && ids.has(n.stage1_notice_id))
+        const blockers = stage2Blockers({
+          mode,
+          today,
+          leaveYear: year,
+          received,
+          chainHasSent: !!firstSent,
+          stage2AlreadySent: s2.some((n) => n.send_status === 'sent'),
+          employed: isEmployed(e.resign_date, today),
+          leaveExempt: !!e.leave_exempt,
+          hasEmail: !!e.email?.trim(),
+          unassigned: un.unassigned,
+        })
+        const stage1Notice = received ?? chain[0]
+        return {
+          mode,
+          employeeId: e.id,
+          employeeName: e.name,
+          stage1Notice,
+          stage1Date: firstSent?.sent_at ? utcToKSTDate(firstSent.sent_at) : (received?.received_at ? utcToKSTDate(received.received_at) : null),
+          remaining,
+          un,
+          employeePlanDates: new Set((latestPlan ?? []).map((p) => p.date)),
+          existingDates,
+          blockers,
+          latestStage2: s2[0] ?? null, // notices 는 created_at 내림차순
+          emailTo: mode === 'test' ? stage1Notice.email_to : (e.email ?? ''),
+        }
+      }
+
+      // test 1차 통보: 체인(최초 + 재발송)별 2차 정보
+      const testS2: Record<string, Stage2Info> = {}
+      const testS1 = notices.filter((n) => n.mode === 'test' && n.stage === 1)
+      for (const n of testS1) {
+        const rootId = chainRootId(n)
+        const chain = pickChain(testS1.filter((x) => x.employee_id === n.employee_id), rootId)
+        const info = buildStage2Info(chain, 'test')
+        if (info) testS2[n.id] = info
+      }
+
       const legal = notices.filter((n) => n.mode === 'legal')
       const list: TargetRow[] = emps
         .filter((e) => isEmployed(e.resign_date, today) && !e.leave_exempt)
@@ -235,6 +340,8 @@ export default function LeavePromotionTab() {
             planDays: plans[0] ? plans[0].plan_days : null,
             stage2Sent: sentS2?.sent_at ? utcToKSTDate(sentS2.sent_at) : null,
             stage2Confirmed: confirmedS2?.confirmed_at ? utcToKSTDate(confirmedS2.confirmed_at) : null,
+            // legal 1차는 발송 API 가 모두 최초 통보에 연결하므로 직원·연도당 체인 1개
+            stage2: s1.length ? buildStage2Info(pickChain(s1, chainRootId(s1[s1.length - 1])), 'legal') : null,
           }
         })
 
@@ -245,6 +352,7 @@ export default function LeavePromotionTab() {
       setRows(list)
       setTestNotices(notices.filter((n) => n.mode === 'test'))
       setRepliesByNotice(replyMap)
+      setTestStage2ByNotice(testS2)
       setLoading(false)
     }
     load()
@@ -253,7 +361,6 @@ export default function LeavePromotionTab() {
 
   const phase = legalPhase(today, year)
   const inLegalWindow = today >= `${year}-07-01` && today <= `${year}-07-10`
-  const exampleDate = addDaysYMD(today, 7)
   const empName = (id: string) => employees.find((e) => e.id === id)?.name ?? '(알 수 없음)'
 
   function legalBlockReason(r: TargetRow): string | null {
@@ -273,11 +380,6 @@ export default function LeavePromotionTab() {
     setPreview({ ...stage1Preview(r.emp, r), title: `1차 촉구 미리보기 — ${r.emp.name}` })
   }
 
-  function openStage2Preview(r: TargetRow) {
-    const mail = buildStage2Email({ name: r.emp.name, year, designatedDates: [exampleDate] })
-    setPreview({ ...mail, title: `2차 지정 통보 미리보기 (예시 날짜, 4단계에서 재작성 예정) — ${r.emp.name}` })
-  }
-
   const legalCount = rows.filter((r) => r.latest).length
 
   return (
@@ -348,7 +450,8 @@ export default function LeavePromotionTab() {
                 <tr><td colSpan={15} className="px-3 py-6 text-center text-gray-400">대상 직원이 없습니다.</td></tr>
               ) : rows.map((r) => {
                 const block = legalBlockReason(r)
-                const unassigned = r.planDays === null ? null : Math.max(0, r.remaining - r.planDays)
+                const s2 = r.stage2
+                const s2n = s2?.latestStage2 ?? null
                 const failed = r.latest?.send_status === 'failed'
                 return (
                   <tr key={r.emp.id} className="border-t border-gray-100 align-top">
@@ -369,9 +472,17 @@ export default function LeavePromotionTab() {
                     <td className="px-2 py-2 text-center text-gray-600">{r.received?.received_at ? utcToKSTDate(r.received.received_at) : '-'}</td>
                     <td className="px-2 py-2 text-center text-gray-600">{r.received?.reply_deadline ?? '-'}</td>
                     <td className="px-2 py-2 text-right">{r.planDays === null ? '-' : fmtDays(r.planDays)}</td>
-                    <td className="px-2 py-2 text-right">{unassigned === null ? (r.received ? fmtDays(r.remaining) : '-') : fmtDays(unassigned)}</td>
-                    <td className="px-2 py-2 text-center text-gray-600">{r.stage2Sent ?? '-'}</td>
-                    <td className="px-2 py-2 text-center text-gray-600">{r.stage2Confirmed ?? '-'}</td>
+                    <td className="px-2 py-2 text-right" title={s2 ? `잔여 ${fmtDays(s2.un.remaining)} − 직원 지정 ${fmtDays(s2.un.employeeDesignated)}` : ''}>
+                      {s2 ? fmtDays(s2.un.unassigned) : '-'}
+                    </td>
+                    <td className="px-2 py-2 text-center text-gray-600 whitespace-nowrap">
+                      {r.stage2Sent ?? '-'}
+                      {s2n?.designated_days != null && <div className="text-[10px] text-gray-400">지정 {fmtDays(Number(s2n.designated_days))}일</div>}
+                      {s2n?.send_status === 'failed' && <div className="text-[10px] text-red-600" title={s2n.send_error ?? ''}>최근 발송 실패</div>}
+                    </td>
+                    <td className={`px-2 py-2 text-center ${s2n?.received_at ? 'text-green-700' : 'text-gray-600'}`}>
+                      {s2n ? (s2n.received_at ? `${reachLabel(s2n)} ${utcToKSTDate(s2n.received_at)}` : (r.stage2Confirmed ?? '미도달')) : '-'}
+                    </td>
                     <td className="px-2 py-2">
                       <div className="flex flex-wrap gap-1">
                         {!r.received && (
@@ -394,10 +505,25 @@ export default function LeavePromotionTab() {
                           className="text-xs px-2 py-1 rounded-md border border-amber-300 text-amber-800 hover:bg-amber-50">테스트 발송</button>
                         <button type="button" onClick={() => openStage1Preview(r)}
                           className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">1차 미리보기</button>
-                        <button type="button" onClick={() => openStage2Preview(r)}
-                          className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 미리보기</button>
+                        {s2 && !(s2n && s2n.send_status === 'sent') && (
+                          <button type="button" disabled={s2.blockers.length > 0}
+                            onClick={() => setStage2Modal({ info: s2 })}
+                            title={s2.blockers.join(' / ')}
+                            className="text-xs px-2 py-1 rounded-md bg-rose-600 text-white disabled:bg-gray-200 disabled:text-gray-500">2차 지정</button>
+                        )}
+                        {s2n && s2n.send_status === 'sent' && !s2n.received_at && !s2n.paper_delivered_at && (
+                          <button type="button" onClick={() => setPaperModal({ notice: s2n, employeeName: r.emp.name })}
+                            className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 종이 교부</button>
+                        )}
+                        {s2n && (
+                          <button type="button" onClick={() => openPrintWindow(s2n)}
+                            className="text-xs px-2 py-1 rounded-md border border-gray-300 hover:bg-gray-50">2차 본문 인쇄</button>
+                        )}
                       </div>
                       {!r.received && block && <div className="text-[10px] text-gray-500 mt-1">발송 불가: {block}</div>}
+                      {s2 && r.received && !(s2n && s2n.send_status === 'sent') && s2.blockers.length > 0 && (
+                        <div className="text-[10px] text-gray-500 mt-1">2차 불가: {s2.blockers.join(' / ')}</div>
+                      )}
                     </td>
                   </tr>
                 )
@@ -408,7 +534,8 @@ export default function LeavePromotionTab() {
         <p className="text-xs text-gray-500">
           대상: 재직(퇴사일 없음 또는 오늘 이후) · 연차 적용 대상(leave_exempt 아님). 부여는 해당 연도 leave_balance.total_granted(없으면 회사 규칙 계산),
           사용은 해당 연도 휴가 신청 기록 합산(연차·금요휴무 1일, 반차 0.5일). 표는 법정(legal) 통보만 집계합니다. 법정 1차 통보 {legalCount}명.
-          미지정 = 잔여 − 제출 계획.
+          미지정 = max(0, 현재 잔여 − 직원 지정 일수). 직원 지정 일수는 최신 사용계획 중 내일 이후이면서 아직 휴가 신청(leave_requests)이 없는 날짜의 합입니다.
+          2차 확인 칸: 도달 방법(확인/종이)과 도달일.
         </p>
 
         {/* 테스트 기록 */}
@@ -428,40 +555,56 @@ export default function LeavePromotionTab() {
                 <thead className="bg-gray-50 text-gray-600">
                   <tr>
                     <th className="px-2 py-2 text-left">직원</th>
+                    <th className="px-2 py-2 text-center">단계</th>
                     <th className="px-2 py-2 text-left">받는 메일</th>
                     <th className="px-2 py-2 text-center">상태</th>
                     <th className="px-2 py-2 text-center">발송</th>
                     <th className="px-2 py-2 text-center">확인</th>
                     <th className="px-2 py-2 text-center">도달</th>
                     <th className="px-2 py-2 text-center">회신 기한</th>
-                    <th className="px-2 py-2 text-right">계획</th>
+                    <th className="px-2 py-2 text-right">계획/지정</th>
+                    <th className="px-2 py-2 text-right">미지정</th>
                     <th className="px-2 py-2 text-left">작업</th>
                   </tr>
                 </thead>
                 <tbody>
                   {testNotices.length === 0 ? (
-                    <tr><td colSpan={9} className="px-3 py-4 text-center text-gray-400">테스트 기록이 없습니다.</td></tr>
+                    <tr><td colSpan={11} className="px-3 py-4 text-center text-gray-400">테스트 기록이 없습니다.</td></tr>
                   ) : testNotices.map((n) => {
                     const rep = repliesByNotice[n.id]
                     const emp = employees.find((e) => e.id === n.employee_id)
                     const st = emp ? rows.find((r) => r.emp.id === emp.id) : undefined
+                    const t2 = n.stage === 1 ? testStage2ByNotice[n.id] : undefined
+                    // 이 test 1차 체인을 근거로 이미 발송 성공한 2차가 있으면 버튼 숨김
+                    const t2Sent = !!t2?.latestStage2 && t2.latestStage2.send_status === 'sent'
                     return (
                       <tr key={n.id} className="border-t border-gray-100">
                         <td className="px-2 py-2">{empName(n.employee_id)}</td>
+                        <td className="px-2 py-2 text-center">{n.stage === 2 ? <span className="text-rose-700 font-semibold">2차</span> : '1차'}</td>
                         <td className="px-2 py-2">{n.email_to}</td>
                         <td className={`px-2 py-2 text-center ${n.send_status === 'failed' ? 'text-red-600' : ''}`} title={n.send_error ?? ''}>{n.send_status}</td>
                         <td className="px-2 py-2 text-center">{kstDateTime(n.sent_at)}</td>
                         <td className="px-2 py-2 text-center">{kstDateTime(n.confirmed_at)}</td>
                         <td className="px-2 py-2 text-center">{n.received_at ? `${reachLabel(n)} ${kstDateTime(n.received_at)}` : '미도달'}</td>
                         <td className="px-2 py-2 text-center">{n.reply_deadline ?? '-'}</td>
-                        <td className="px-2 py-2 text-right">{rep ? fmtDays(rep.plan_days) : '-'}</td>
+                        <td className="px-2 py-2 text-right">
+                          {n.stage === 2 ? (n.designated_days != null ? `지정 ${fmtDays(Number(n.designated_days))}` : '-') : (rep ? fmtDays(rep.plan_days) : '-')}
+                        </td>
+                        <td className="px-2 py-2 text-right" title={t2 ? `잔여 ${fmtDays(t2.un.remaining)} − 직원 지정 ${fmtDays(t2.un.employeeDesignated)}` : ''}>
+                          {t2 ? fmtDays(t2.un.unassigned) : '-'}
+                        </td>
                         <td className="px-2 py-2">
                           <div className="flex flex-wrap gap-1">
                             {!n.paper_delivered_at && !n.received_at && (
                               <button type="button" onClick={() => setPaperModal({ notice: n, employeeName: empName(n.employee_id) })}
                                 className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">종이 교부 등록</button>
                             )}
-                            {n.received_at && (
+                            {n.stage === 1 && n.received_at && t2 && !t2Sent && (
+                              <button type="button" disabled={t2.blockers.length > 0} title={t2.blockers.join(' / ')}
+                                onClick={() => setStage2Modal({ info: t2 })}
+                                className="px-2 py-0.5 rounded border border-rose-300 text-rose-700 hover:bg-rose-50 disabled:opacity-40">2차 테스트 발송</button>
+                            )}
+                            {n.stage === 1 && n.received_at && (
                               <button type="button"
                                 onClick={() => setReplyModal({ notice: n, employeeName: empName(n.employee_id), remaining: st?.remaining ?? Number.POSITIVE_INFINITY })}
                                 className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">대리 등록</button>
@@ -513,6 +656,16 @@ export default function LeavePromotionTab() {
         />
       )}
 
+      {stage2Modal && (
+        <Stage2Dialog
+          info={stage2Modal.info}
+          year={year}
+          today={today}
+          onClose={() => setStage2Modal(null)}
+          onDone={(ok, text) => { setFlash({ ok, text }); setStage2Modal(null); reload() }}
+        />
+      )}
+
       {replyModal && (
         <ReplyDialog
           modal={replyModal}
@@ -693,7 +846,9 @@ function PaperDialog({ modal, onClose, onDone }: {
   return (
     <Modal
       title={`종이 교부 등록 — ${modal.employeeName}`}
-      subtitle="통보서를 직원에게 직접 건넨 일시를 등록합니다. 아직 도달 기록이 없으면 이 일시가 도달 시각이 되고 회신 기한이 계산됩니다. 한 번 등록하면 수정할 수 없습니다."
+      subtitle={modal.notice.stage === 2
+        ? '2차 지정 통보서를 직원에게 직접 건넨 일시를 등록합니다. 아직 도달 기록이 없으면 이 일시가 도달 시각이 됩니다(2차는 회신 기한 없음). 한 번 등록하면 수정할 수 없습니다.'
+        : '통보서를 직원에게 직접 건넨 일시를 등록합니다. 아직 도달 기록이 없으면 이 일시가 도달 시각이 되고 회신 기한이 계산됩니다. 한 번 등록하면 수정할 수 없습니다.'}
       onClose={onClose}
       footer={
         <button type="button" onClick={save} disabled={saving}
@@ -797,3 +952,216 @@ function ReplyDialog({ modal, year, today, onClose, onDone }: {
     </Modal>
   )
 }
+
+// ─────────────────────────────────────────────────────
+// 2차 사용일 지정 (법정 / 테스트 공용 창)
+// ─────────────────────────────────────────────────────
+const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토']
+const UNIT_CYCLE: (PlanUnit | null)[] = [null, 'FULL', 'AM', 'PM']
+
+function Stage2Dialog({ info, year, today, onClose, onDone }: {
+  info: Stage2Info; year: number; today: string; onClose: () => void; onDone: (ok: boolean, text: string) => void
+}) {
+  const isTest = info.mode === 'test'
+  const tomorrow = addDaysYMD(today, 1)
+  const yearEnd = `${year}-12-31`
+  const [holidays, setHolidays] = useState<Set<string>>(new Set())
+  const [holidayErr, setHolidayErr] = useState('')
+  const [holidayLoaded, setHolidayLoaded] = useState(false)
+  const [plan, setPlan] = useState<Record<string, PlanUnit>>({})
+  const [cal, setCal] = useState<{ y: number; m: number }>({ y: Number(tomorrow.slice(0, 4)), m: Number(tomorrow.slice(5, 7)) })
+  const [showPreview, setShowPreview] = useState(false)
+  const [previewed, setPreviewed] = useState(false)
+  const [agree, setAgree] = useState(false)
+  const [sending, setSending] = useState(false)
+  const [errs, setErrs] = useState<string[]>([])
+
+  useEffect(() => {
+    let active = true
+    if (tomorrow > yearEnd) { setHolidayLoaded(true); return }
+    fetch(`/api/leave-promotion/holidays?from=${tomorrow}&to=${yearEnd}`, { cache: 'no-store' })
+      .then((r) => r.json())
+      .then((j) => {
+        if (!active) return
+        if (j.ok) setHolidays(new Set<string>(j.holidays))
+        else setHolidayErr(j.error || '공휴일 조회 실패')
+      })
+      .catch(() => { if (active) setHolidayErr('공휴일 조회 실패') })
+      .finally(() => { if (active) setHolidayLoaded(true) })
+    return () => { active = false }
+  }, [tomorrow, yearEnd])
+
+  const items: PlanItem[] = Object.entries(plan).map(([date, unit]) => ({ date, unit })).sort((a, b) => a.date.localeCompare(b.date))
+  const total = sumPlanDays(items)
+  const target = info.un.unassigned
+  const matches = total === target && items.length > 0
+
+  function blockedReason(date: string): string | null {
+    if (date <= today) return '오늘·지난 날짜'
+    if (date > yearEnd) return '사용 기한 이후'
+    if (isWeekendYMD(date)) return '토·일'
+    if (holidays.has(date)) return '공휴일'
+    if (info.existingDates.has(date)) return '기존 휴가'
+    if (info.employeePlanDates.has(date)) return '직원 계획'
+    return null
+  }
+
+  function toggle(date: string) {
+    setPreviewed(false); setShowPreview(false)
+    setPlan((prev) => {
+      const next = UNIT_CYCLE[(UNIT_CYCLE.indexOf(prev[date] ?? null) + 1) % UNIT_CYCLE.length]
+      const c = { ...prev }
+      if (next) c[date] = next
+      else delete c[date]
+      return c
+    })
+  }
+
+  function clientErrors(): string[] {
+    return [
+      ...validatePlan(items, { today, leaveYear: year, remainingDays: target, existingDates: info.existingDates, isHoliday: (d) => holidays.has(d) }),
+      ...validateStage2Extra(items, { employeePlanDates: info.employeePlanDates, unassigned: target }),
+    ]
+  }
+
+  const mail = buildStage2Email({
+    name: info.employeeName,
+    year,
+    stage1Date: info.stage1Date ?? '-',
+    remainingDays: info.un.remaining,
+    employeeDesignatedDays: info.un.employeeDesignated,
+    designatedDays: total,
+    plan: items,
+  })
+
+  function openPreview() {
+    const e = clientErrors()
+    if (e.length) { setErrs(e); return }
+    setErrs([]); setShowPreview(true); setPreviewed(true)
+  }
+
+  async function send() {
+    const e = clientErrors()
+    if (e.length) { setErrs(e); return }
+    if (!previewed) { setErrs(['미리보기를 먼저 확인해 주세요.']); return }
+    if (!isTest && !agree) { setErrs(['발송 확인에 체크해 주세요.']); return }
+    setSending(true); setErrs([])
+    try {
+      const res = await fetch('/api/leave-promotion/send-stage2', {
+        method: 'POST',
+        headers: { 'Content-Type': 'application/json' },
+        body: JSON.stringify({ stage1_notice_id: info.stage1Notice.id, plan: items }),
+      })
+      const json = await res.json().catch(() => ({}))
+      if (!res.ok || !json.ok) {
+        if (json.notice_id) { onDone(false, `${info.employeeName}: ${json.error || '발송 실패'}`); return } // 기록은 남음
+        setErrs(json.errors?.length ? json.errors : [json.error || '발송 실패'])
+        return
+      }
+      onDone(true, `${info.employeeName}: ${isTest ? `2차 테스트 통보를 ${json.to} 로` : '2차 지정 통보를'} 발송했습니다. (지정 ${fmtDays(json.designated_days)}일)`)
+    } catch {
+      setErrs(['네트워크 오류가 발생했습니다.'])
+    } finally {
+      setSending(false)
+    }
+  }
+
+  // 달력
+  const firstDow = new Date(Date.UTC(cal.y, cal.m - 1, 1)).getUTCDay()
+  const daysInMonth = new Date(Date.UTC(cal.y, cal.m, 0)).getUTCDate()
+  const minYM = Number(tomorrow.slice(0, 4)) * 12 + Number(tomorrow.slice(5, 7))
+  const maxYM = year * 12 + 12
+  const curYM = cal.y * 12 + cal.m
+  function move(delta: number) {
+    const v = curYM + delta
+    if (v < minYM || v > maxYM) return
+    const y = Math.floor((v - 1) / 12)
+    setCal({ y, m: v - y * 12 })
+  }
+
+  return (
+    <Modal
+      title={`${isTest ? '🧪 2차 테스트 발송' : '2차 사용일 지정 통보'} — ${info.employeeName}`}
+      subtitle={isTest
+        ? `테스트 통보는 1차와 같은 ${info.emailTo} 로만 발송되며 직원에게는 발송되지 않습니다. 회신 기한·10/31 조건은 적용하지 않습니다.`
+        : `법정 2차 통보로 ${info.emailTo} 에 발송합니다. 발송 기록은 삭제할 수 없습니다.`}
+      onClose={onClose}
+      footer={
+        <>
+          <button type="button" onClick={openPreview} disabled={!matches || !holidayLoaded}
+            className="text-sm px-4 py-1.5 rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-40">미리보기</button>
+          <button type="button" onClick={send} disabled={!matches || !previewed || sending || (!isTest && !agree)}
+            className={`text-sm px-4 py-1.5 rounded-lg text-white disabled:opacity-40 ${isTest ? 'bg-amber-600' : 'bg-rose-600'}`}>
+            {sending ? '발송 중…' : isTest ? '2차 테스트 발송' : '발송'}
+          </button>
+        </>
+      }
+    >
+      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
+        <div className="rounded-lg bg-gray-50 p-2"><div className="text-[11px] text-gray-500">현재 잔여</div><div className="font-semibold">{fmtDays(info.un.remaining)}일</div></div>
+        <div className="rounded-lg bg-gray-50 p-2"><div className="text-[11px] text-gray-500">직원 지정</div><div className="font-semibold">{fmtDays(info.un.employeeDesignated)}일</div></div>
+        <div className="rounded-lg bg-rose-50 p-2"><div className="text-[11px] text-rose-700">미지정 (회사 지정 대상)</div><div className="font-bold text-rose-700">{fmtDays(target)}일</div></div>
+        <div className={`rounded-lg p-2 ${matches ? 'bg-green-50' : 'bg-amber-50'}`}><div className="text-[11px] text-gray-500">선택 합계</div><div className="font-semibold">{fmtDays(total)}일</div></div>
+      </div>
+      {info.un.excluded.length > 0 && (
+        <div className="text-[11px] text-gray-500">
+          직원 계획 중 미반영: {info.un.excluded.map((x) => `${x.item.date}(${x.reason === 'already_requested' ? '이미 휴가 신청됨' : '오늘·지난 날짜'})`).join(', ')}
+        </div>
+      )}
+      {holidayErr && <div className="text-xs text-red-600">공휴일 목록을 불러오지 못했습니다: {holidayErr} (서버에서 다시 검증합니다)</div>}
+
+      <div className="text-xs text-gray-500">
+        날짜를 누를 때마다 종일 → 오전 반차 → 오후 반차 → 해제. 합계가 미지정 {fmtDays(target)}일과 같아야 미리보기·발송할 수 있습니다.
+      </div>
+      <div className="flex items-center justify-between">
+        <button type="button" onClick={() => move(-1)} disabled={curYM <= minYM} className="px-2 py-1 text-sm rounded border border-gray-200 disabled:opacity-30">◀</button>
+        <div className="text-sm font-semibold">{cal.y}년 {cal.m}월</div>
+        <button type="button" onClick={() => move(1)} disabled={curYM >= maxYM} className="px-2 py-1 text-sm rounded border border-gray-200 disabled:opacity-30">▶</button>
+      </div>
+      <div className="grid grid-cols-7 gap-1 text-center text-xs">
+        {WEEKDAY_KO.map((w, i) => (
+          <div key={w} className={`py-1 font-semibold ${i === 0 ? 'text-red-500' : i === 6 ? 'text-blue-500' : 'text-gray-500'}`}>{w}</div>
+        ))}
+        {Array.from({ length: firstDow }).map((_, i) => <div key={`b${i}`} />)}
+        {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((d) => {
+          const date = `${cal.y}-${String(cal.m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
+          const reason = blockedReason(date)
+          const unit = plan[date]
+          const label = reason === '공휴일' || reason === '기존 휴가' || reason === '직원 계획' ? reason : ''
+          return (
+            <button key={date} type="button" disabled={!!reason || !holidayLoaded} onClick={() => toggle(date)} title={reason ?? ''}
+              className={`rounded-md py-1.5 border text-xs ${reason
+                ? (label ? 'text-red-400 bg-red-50 border-transparent' : 'text-gray-300 border-transparent')
+                : unit === 'FULL' ? 'bg-rose-600 text-white border-rose-600'
+                : unit === 'AM' ? 'bg-sky-200 text-sky-900 border-sky-300'
+                : unit === 'PM' ? 'bg-cyan-200 text-cyan-900 border-cyan-300'
+                : 'border-gray-200 hover:bg-gray-50'}`}>
+              <div>{d}</div>
+              <div className="text-[9px] leading-none h-3">{label || (unit === 'FULL' ? '종일' : unit === 'AM' ? '오전' : unit === 'PM' ? '오후' : '')}</div>
+            </button>
+          )
+        })}
+      </div>
+      {items.length > 0 && (
+        <div className="text-xs text-gray-700">
+          선택: {items.map((i) => `${i.date}(${WEEKDAY_KO[new Date(i.date + 'T00:00:00Z').getUTCDay()]})·${i.unit === 'FULL' ? '종일' : i.unit === 'AM' ? '오전' : '오후'}`).join(', ')}
+          <button type="button" onClick={() => { setPlan({}); setPreviewed(false); setShowPreview(false) }} className="ml-2 text-red-500">모두 해제</button>
+        </div>
+      )}
+
+      {showPreview && (
+        <div className="border-t border-gray-100 pt-3">
+          <div className="text-[11px] text-gray-500 mb-2">미리보기 — 실제 본문에는 확인 링크와 담당자·연락처(환경변수)가 들어갑니다.</div>
+          <MailView mail={{ ...mail, subject: isTest ? `[테스트] ${mail.subject}` : mail.subject }} />
+        </div>
+      )}
+      {!isTest && (
+        <label className="flex items-start gap-2 text-sm text-gray-800">
+          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-1" />
+          <span>{year}년 법정 2차 사용일 지정 통보로 발송합니다. (오늘 {today})</span>
+        </label>
+      )}
+      {errs.length > 0 && <ul className="text-xs text-red-600 list-disc pl-5">{errs.map((e, i) => <li key={i}>{e}</li>)}</ul>}
+    </Modal>
+  )
+}
diff --git a/app/api/leave-notice/[token]/confirm/route.ts b/app/api/leave-notice/[token]/confirm/route.ts
index 3b5441b..55962ce 100644
--- a/app/api/leave-notice/[token]/confirm/route.ts
+++ b/app/api/leave-notice/[token]/confirm/route.ts
@@ -9,6 +9,7 @@ import {
   NOTICE_COLUMNS, TOKEN_RE, clientMeta, fmtKSTDateTime, markReceivedIfEmpty, serviceClient,
   verifyPinWithLock, type NoticeRecord,
 } from '@/lib/leave/promoServer'
+import { markReceivedOnlyIfEmpty } from '@/lib/leave/stage2Server'
 
 export const dynamic = 'force-dynamic'
 
@@ -55,7 +56,10 @@ export async function POST(req: Request, { params }: { params: Promise<{ token:
       return NextResponse.json({ ok: true, already: true, confirmed_at: fmtKSTDateTime(again?.confirmed_at), reply_deadline: again?.reply_deadline ?? null })
     }
 
-    const recv = await markReceivedIfEmpty(sb, notice.id, confirmedAt, 'pin_confirm')
+    // 2차 통보는 회신 기한 없이 도달만 기록
+    const recv = notice.stage === 2
+      ? await markReceivedOnlyIfEmpty(sb, notice.id, confirmedAt, 'pin_confirm')
+      : await markReceivedIfEmpty(sb, notice.id, confirmedAt, 'pin_confirm')
     if (recv.error) throw new Error(recv.error)
 
     const { data: after } = await sb.from('leave_promotion_notices').select('reply_deadline').eq('id', notice.id).maybeSingle()
diff --git a/app/api/leave-notice/[token]/route.ts b/app/api/leave-notice/[token]/route.ts
index 0e00f78..2b9d77e 100644
--- a/app/api/leave-notice/[token]/route.ts
+++ b/app/api/leave-notice/[token]/route.ts
@@ -44,6 +44,18 @@ export async function GET(_req: Request, { params }: { params: Promise<{ token:
     if (repErr) throw new Error(repErr.message)
     const latest = replies?.[0] ?? null
 
+    // 2차 통보: 회사 지정 사용일 (본인 통보의 지정 내용만)
+    let designated: { plan: unknown; designated_days: number } | null = null
+    if (notice.stage === 2) {
+      const { data: d2, error: d2Err } = await sb
+        .from('leave_promotion_notices')
+        .select('designated_plan, designated_days')
+        .eq('id', notice.id)
+        .maybeSingle()
+      if (d2Err) throw new Error(d2Err.message)
+      designated = { plan: d2?.designated_plan ?? [], designated_days: Number(d2?.designated_days ?? 0) }
+    }
+
     // 사용계획 선택 가능 기간(오늘 ~ 연도 말)의 공휴일 목록 — 화면 달력 표시·선택 차단용 (최종 검증은 reply API)
     const today = todayKST()
     const yearEnd = `${notice.leave_year}-12-31`
@@ -76,6 +88,7 @@ export async function GET(_req: Request, { params }: { params: Promise<{ token:
         submitted_via: latest.submitted_via,
         submitted_at: fmtKSTDateTime(latest.submitted_at),
       } : null,
+      designated,
       holidays,
       today,
     }, { headers: NO_STORE })
diff --git a/app/api/leave-promotion/paper/route.ts b/app/api/leave-promotion/paper/route.ts
index 7b5da58..831e254 100644
--- a/app/api/leave-promotion/paper/route.ts
+++ b/app/api/leave-promotion/paper/route.ts
@@ -8,6 +8,7 @@
 import { NextResponse } from 'next/server'
 import { requireAdmin } from '@/lib/auth/require-admin'
 import { UUID_RE, markReceivedIfEmpty, serviceClient } from '@/lib/leave/promoServer'
+import { markReceivedOnlyIfEmpty } from '@/lib/leave/stage2Server'
 
 const LOCAL_DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
 
@@ -68,7 +69,10 @@ export async function POST(req: Request) {
       return NextResponse.json({ ok: false, error: '이미 종이 교부가 등록된 통보입니다.' }, { status: 409 })
     }
 
-    const recv = await markReceivedIfEmpty(sb, noticeId, deliveredISO, 'paper')
+    // 2차 통보는 회신 기한 없이 도달만 기록
+    const recv = notice.stage === 2
+      ? { ...(await markReceivedOnlyIfEmpty(sb, noticeId, deliveredISO, 'paper')), deadline: null, holidaySource: null }
+      : await markReceivedIfEmpty(sb, noticeId, deliveredISO, 'paper')
     if (recv.error) throw new Error(recv.error)
 
     return NextResponse.json({
diff --git a/app/leave-notice/[token]/LeaveNoticeClient.tsx b/app/leave-notice/[token]/LeaveNoticeClient.tsx
index 0678c3d..b420e7d 100644
--- a/app/leave-notice/[token]/LeaveNoticeClient.tsx
+++ b/app/leave-notice/[token]/LeaveNoticeClient.tsx
@@ -51,6 +51,7 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
   const [loadError, setLoadError] = useState('')
   const [notice, setNotice] = useState<NoticeView | null>(null)
   const [latestPlan, setLatestPlan] = useState<LatestPlan>(null)
+  const [designated, setDesignated] = useState<{ plan: PlanItem[]; designated_days: number } | null>(null) // 2차 통보
   const [today, setToday] = useState('')
   const [holidays, setHolidays] = useState<Set<string>>(new Set())
 
@@ -77,6 +78,7 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
       if (!json.ok) { setLoadError(json.error || '조회 실패'); return }
       setNotice(json.notice)
       setLatestPlan(json.latest_plan)
+      setDesignated(json.designated ? { plan: Array.isArray(json.designated.plan) ? json.designated.plan : [], designated_days: Number(json.designated.designated_days) || 0 } : null)
       setToday(json.today)
       setHolidays(new Set<string>(Array.isArray(json.holidays) ? json.holidays : []))
       setCalYM((prev) => prev ?? { y: Number(json.today.slice(0, 4)), m: Number(json.today.slice(5, 7)) })
@@ -211,11 +213,13 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
               ? <>확인됨 ({notice.received_at}, {notice.received_via === 'paper' ? '종이 교부' : '수령 확인'})</>
               : <span className="text-gray-500">아직 수령 확인 전</span>}
           </div>
+          {notice.stage === 1 && (
           <div className="text-gray-700">
             회신 기한: {notice.reply_deadline
               ? <span className={deadlinePassed ? 'text-red-600 font-semibold' : 'font-semibold'}>{notice.reply_deadline}{deadlinePassed ? ' (지남)' : ''}</span>
               : <span className="text-gray-500">수령 확인 후 계산됩니다</span>}
           </div>
+          )}
           <div className="text-gray-700">현재 잔여 연차: <span className="font-semibold">{fmtDays(notice.current_remaining)}일</span></div>
         </div>
 
@@ -254,6 +258,19 @@ export default function LeaveNoticeClient({ token }: { token: string }) {
           {confirmMsg && <div className="text-sm text-gray-700">{confirmMsg}</div>}
         </div>
 
+        {/* 2차: 회사 지정 연차 사용일 */}
+        {notice.stage === 2 && designated && (
+          <div className="bg-white rounded-xl border border-gray-200 p-4 text-sm space-y-2">
+            <div className="font-bold text-gray-900">회사 지정 연차 사용일 ({fmtDays(designated.designated_days)}일)</div>
+            <ul className="list-disc pl-5 text-gray-800">
+              {[...designated.plan].sort((a, b) => a.date.localeCompare(b.date)).map((p) => (
+                <li key={p.date}>{p.date} ({WEEKDAYS[new Date(p.date + 'T00:00:00Z').getUTCDay()]}) · {PLAN_UNIT_LABEL[p.unit] ?? p.unit}</li>
+              ))}
+            </ul>
+            <p className="text-xs text-gray-500">지정된 휴가일에 변경이 필요한 사정이 있는 경우에는 사전에 회사 담당자와 협의해 주시기 바랍니다.</p>
+          </div>
+        )}
+
         {/* 제출한 계획 */}
         {latestPlan && (
           <div className="bg-white rounded-xl border border-gray-200 p-4 text-sm space-y-2">
diff --git a/lib/leave/promotionTemplate.ts b/lib/leave/promotionTemplate.ts
index 89a48ee..7dd2e5d 100644
--- a/lib/leave/promotionTemplate.ts
+++ b/lib/leave/promotionTemplate.ts
@@ -81,25 +81,53 @@ export function buildStage1Email(p: {
   return { subject, body }
 }
 
+// 2차 지정 통보의 사용일 단위 표기 (planValidation 의 PlanUnit 과 같은 값)
+export type DesignatedItem = { date: string; unit: 'FULL' | 'AM' | 'PM' }
+const UNIT_TEXT: Record<DesignatedItem['unit'], string> = { FULL: '종일', AM: '오전 반차', PM: '오후 반차' }
+
+// 2차: 사용일 지정 통보 (근로기준법 제61조 제1항 제2호)
 export function buildStage2Email(p: {
   name: string
   year: number
-  designatedDates: string[] // YYYY-MM-DD 목록
+  stage1Date: string            // 1차 촉구일 (YYYY-MM-DD, KST)
+  remainingDays: number         // 현재 미사용 연차
+  employeeDesignatedDays: number // 근로자가 사용시기를 지정한 미사용 연차
+  designatedDays: number        // 회사 지정 대상 연차
+  plan: DesignatedItem[]        // 회사 지정 사용일
+  confirmUrl?: string           // 없으면 {{CONFIRM_URL}}
+  contact?: PromotionContact
 }): PromotionEmail {
-  const subject = `[연차 사용일 지정 통보] ${p.name}님 ${p.year}년 연차 사용일 안내`
-  const dates = [...p.designatedDates].sort()
+  const d = fmtDays(p.designatedDays)
+  const subject = `[연차 사용일 지정 통보] ${p.name}님 ${p.year}년 미사용 연차 ${d}일`
+  const items = [...p.plan].sort((a, b) => a.date.localeCompare(b.date))
   const body = [
     `${p.name}님, 안녕하세요.`,
     ``,
-    `${p.year}년 미사용 연차에 대하여 사용 시기 지정 촉구 후 정해진 기한 내에 사용 시기 통보가 없어, 근로기준법 제61조에 따라 회사가 아래와 같이 연차 사용일을 지정하여 통보합니다.`,
+    `${COMPANY_NAME}는 근로기준법 제61조 제1항 제2호에 따라 사용시기가 지정되지 않은 미사용 연차유급휴가의 사용일을 아래와 같이 지정하여 통보합니다.`,
+    ``,
+    `■ 연차 사용촉진 현황`,
+    `- 대상 연도: ${p.year}년`,
+    `- 1차 촉구일: ${p.stage1Date}`,
+    `- 현재 미사용 연차: ${fmtDays(p.remainingDays)}일`,
+    `- 근로자가 사용시기를 지정한 미사용 연차: ${fmtDays(p.employeeDesignatedDays)}일`,
+    `- 회사 지정 대상 연차: ${d}일`,
+    `- 사용 기한: ${p.year}년 12월 31일`,
+    ``,
+    `■ 회사 지정 연차 사용일`,
+    ...items.map((i) => `${fmtDateWithWeekday(i.date)} · ${UNIT_TEXT[i.unit]}`),
+    `합계: ${d}일`,
     ``,
-    `■ 지정 사용일 (${dates.length}일)`,
-    ...dates.map((d) => `  - ${fmtDateWithWeekday(d)}`),
+    `위에 지정된 휴가일은 유급휴가일입니다. 해당 휴가시간 동안에는 출근하거나 업무를 수행하지 마시고 자유롭게 휴가를 사용하시기 바랍니다.`,
+    `회사는 지정된 휴가시간 동안 근로를 요청하거나 근로제공을 수령하지 않을 예정입니다.`,
+    `회사가 근로기준법 제61조에 따른 사용촉진 절차를 적법하게 이행하고 휴가 사용을 보장하였음에도 근로자가 휴가를 사용하지 않아 소멸한 경우에는 관계 법령에 따라 미사용 연차유급휴가에 대한 보상 의무가 면제될 수 있습니다.`,
+    `지정된 휴가일에 변경이 필요한 사정이 있는 경우에는 사전에 회사 담당자와 협의해 주시기 바랍니다.`,
     ``,
-    `아래 링크에서 본 통보 내용을 확인해 주시기 바랍니다.`,
-    `[확인했습니다] ${CONFIRM_URL_PLACEHOLDER}`,
+    `아래 링크에서 본 통보 내용의 수령을 확인해 주시기 바랍니다.`,
+    `[통보 내용 수령 확인] ${p.confirmUrl || CONFIRM_URL_PLACEHOLDER}`,
     ``,
-    `발신: 주식회사 보누스메이트`,
+    `수령 확인은 통보 내용을 받았다는 사실을 확인하기 위한 것으로, 근로자의 법정 권리를 포기한다는 의미가 아닙니다.`,
+    ``,
+    ...contactLines(p.contact),
   ].join('\n')
   return { subject, body }
 }
```
