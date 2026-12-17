# 연차 사용촉진 기능 — 2단계 보고 (공통 계산 함수 + 관리자 "연차촉진" 탭)

- 작성일: 2026-12-15 (KST)
- 범위: 조회·미리보기만 구현했습니다.
- 하지 않은 것: DB 쓰기(insert/update) 코드, 메일 발송 코드, API route, commit/push, service_role PostgREST 호출.
- 수정한 기존 파일: `app/admin/hr/hr-client.tsx` 1개(4줄 추가, 1줄 변경). 그 외 기존 파일은 수정하지 않았습니다.

## A. 공통 계산 함수

### `lib/leave/calcRemaining.ts`
| 함수 | 내용 |
|---|---|
| `calcLegalLeaveDays(hireDate, year)` | `app/leave/page.tsx:423-440`을 로직 변경 없이 복사(원본 위치를 주석에 표기). `calcCompanyLeaveDays`가 쓰는 보조 함수입니다 |
| `calcCompanyLeaveDays(hireDate, year, careerStartYear)` | `app/leave/page.tsx:444-450`을 로직 변경 없이 복사(원본 위치를 주석에 표기) |
| `leaveWeight(type)` | 대문자로 바꾼 뒤 ANNUAL·FRIDAY_OFF는 1, HALF_AM·HALF_PM은 0.5, 그 외는 0. 기존 `app/leave/page.tsx:516`, `app/admin/employees/page.tsx:233`과 같은 식입니다 |
| `computeUsedMap(requests, employees)` | `employee_id`를 쓰고, null이면 `user_id → employees.auth_user_id`로 찾습니다. 매핑되지 않는 행은 건너뜁니다. **status 필터 없음**(기존과 동일) |
| `computeRemaining(total, used)` | `Math.max(0, total - used)` |
| `isEmployed(resignDate, todayKST)` | `!resignDate \|\| resignDate > todayKST` (YYYY-MM-DD 문자열 비교) |

### `lib/leave/promotionTemplate.ts`
| 함수 | 내용 |
|---|---|
| `buildStage1Email({name, year, remainingDays, replyDeadline})` | 제목 `[연차 사용시기 지정 촉구] {name}님 {year}년 잔여 연차 {n}일`. 본문에 잔여 일수, 사용기한 `{year}-12-31`, 지시서의 법정 문구 원문, 확인 링크 자리 `{{CONFIRM_URL}}`, "발신: 주식회사 보누스메이트" 포함 |
| `buildStage2Email({name, year, designatedDates})` | 제목 `[연차 사용일 지정 통보] {name}님 {year}년 연차 사용일 안내`. 본문에 지정 사용일 목록(요일 포함), "지정일에 출근하시더라도 회사는 근로를 제공받지 않으며, 해당 연차는 사용한 것으로 처리됩니다.", 근로기준법 제61조 근거, `{{CONFIRM_URL}}`, 발신 포함 |
| `addDaysYMD(ymd, n)` | YYYY-MM-DD 문자열에 n일을 더합니다. `Date.UTC`로 달력 날짜만 계산하므로 시간대 영향이 없습니다. `new Date().toISOString()`은 쓰지 않습니다 |

- 본문은 일반 텍스트(줄바꿈 포함)입니다. HTML 메일로 감싸는 작업은 3단계에서 합니다.

## B. 관리자 탭

### 새 파일 `app/admin/hr/LeavePromotionTab.tsx`
- **연도 선택:** 기본값은 `todayKST()`의 연도이고, 선택지는 올해 ±1년입니다.
- **법정 시기 안내:** "1차 촉구 {year}-07-01 ~ {year}-07-10 / 2차 지정 통보 {year}-10-31까지"를 표시하고, 오늘(KST) 기준 상태를 함께 보여 줍니다.
  - 7/1 이전: 기간 전
  - 7/1~7/10: 1차 기간
  - 7/11~10/31: 2차 기간
  - 그 이후: 기한 지남
- **직원 표:** 이름 / 부여 / 사용 / 잔여 / 이메일 유무 / 1차 발송·확인 / 2차 발송·확인 / 미리보기
  - 대상: `isEmployed(resign_date, todayKST()) && !leave_exempt`. `is_active`는 쓰지 않습니다.
  - 부여: `leave_balance`(해당 연도)의 `total_granted`. 행이 없으면 `calcCompanyLeaveDays`로 계산합니다.
  - 사용·잔여: 해당 연도 `leave_requests`(`leave_date` 1/1~12/31)를 `computeUsedMap`·`computeRemaining`으로 계산합니다. `leave_balance.used_days`·`remaining_days`는 조회하지 않습니다.
  - 1차·2차 기록: `leave_promotion_notices`에서 `leave_year=연도`인 행 중 `send_status='sent'`인 최신 건을 보여 줍니다. 날짜는 `utcToKSTDate`로 변환합니다.
  - **테이블이 아직 없으면 조회 오류가 납니다.** 이때 표는 그대로 보이고, 발송·확인 칸만 "-"로 표시한 뒤 노란 안내 문구를 띄웁니다.
- **[1차 미리보기]:** `buildStage1Email`의 결과를 모달로 보여 줍니다. `replyDeadline`은 `addDaysYMD(todayKST(), 10)`입니다. 발송 버튼은 없습니다.
- **[2차 미리보기]:** 지정일 입력 UI 없이 예시 날짜 1개(`todayKST()+7일`)로 보여 주기만 합니다.
- **DB 접근:** 브라우저 클라이언트(`lib/supabase/browser`)로 SELECT 4건만 실행합니다(employees, leave_balance, leave_requests, leave_promotion_notices).

### `app/admin/hr/hr-client.tsx` 수정 (str_replace 3건)

**[1] import와 Tab 타입**
- 찾을 코드:
  ```ts
  import AttendanceAdminClient from "@/app/admin/attendance/attendance-admin-client";

  type Tab = "EMPLOYEES" | "PAYROLL" | "OFFICE" | "ATTENDANCE";
  ```
- 바꿀 코드:
  ```ts
  import AttendanceAdminClient from "@/app/admin/attendance/attendance-admin-client";
  import LeavePromotionTab from "@/app/admin/hr/LeavePromotionTab";

  type Tab = "EMPLOYEES" | "PAYROLL" | "OFFICE" | "ATTENDANCE" | "LEAVE_PROMO";
  ```

**[2] 탭 목록 맨 뒤에 1개 추가**
- 찾을 코드:
  ```ts
      { key: "ATTENDANCE",label: "🕐 출퇴근" },
    ];
  ```
- 바꿀 코드:
  ```ts
      { key: "ATTENDANCE",label: "🕐 출퇴근" },
      { key: "LEAVE_PROMO", label: "📨 연차촉진" },
    ];
  ```

**[3] 탭 콘텐츠 렌더 1줄 추가**
- 찾을 코드:
  ```tsx
        {tab === "ATTENDANCE" && <AttendanceAdminClient />}
  ```
- 바꿀 코드:
  ```tsx
        {tab === "ATTENDANCE" && <AttendanceAdminClient />}
        {tab === "LEAVE_PROMO" && <LeavePromotionTab />}
  ```

### 줄 단위 영향 분석

| 줄(수정 후) | 변경 | 영향 |
|---|---|---|
| 10 | import 1줄 추가 | 새 컴포넌트를 불러옵니다. 기존 import에는 영향이 없습니다 |
| 12 | `Tab` 유니온에 `"LEAVE_PROMO"` 추가 | 타입만 넓어집니다. 초기값 계산(`?tab=payroll`이면 PAYROLL, 아니면 EMPLOYEES)은 그대로라 기존 진입 동작이 같습니다 |
| 59 | `tabs` 배열 맨 끝에 1개 추가 | 기존 4개 탭의 순서·라벨은 그대로이고, 버튼이 하나 더 그려집니다 |
| 122 | 조건부 렌더 1줄 추가 | `tab === "LEAVE_PROMO"`일 때만 렌더되므로 기존 탭 화면에는 영향이 없습니다 |

- ADMIN 판정(줄 45~52)과 proxy 경로 보호(`/admin/hr`는 ADMIN 전용)는 변경하지 않았고, 새 탭에도 그대로 적용됩니다.
- **알려진 사소한 점(수정하지 않음):** `document.title` 로직(줄 37~43)은 EMPLOYEES가 아니면 모두 "급여관리"로 표시합니다. 그래서 연차촉진 탭에서도 브라우저 제목이 "급여관리 | BONUSMATE ERP"로 나옵니다. 출퇴근·회사위치 탭도 원래 같은 동작입니다. 고치려면 이 블록을 수정해야 해서 이번 범위에서는 손대지 않았습니다.

## C. 검증

### 1. `.next` 삭제 후 빌드
- dev 서버는 실행 중이 아니었고, `.next`를 삭제한 뒤 진행했습니다.
- `npx tsc --noEmit`: **통과** (오류 0건, exit 0)
- `npx next build`: **통과** (`✓ Compiled successfully`, exit 0, `/admin/hr` 라우트 포함)

### 2. 2026년 표 값 화면 확인: **미확인**
- 이유: 로컬에서 ADMIN으로 로그인할 계정 정보가 없고, 로그인을 시도하지 않았습니다. DB 직접 조회도 지시 D에 따라 하지 않았습니다.
- **대신 한 확인:** DB 호출 없이 새 함수만 Node로 실행해 결과를 점검했습니다.
  - `leaveWeight`: `annual, FRIDAY_OFF, half_am, HALF_PM, SPECIAL, REMOTE, null` → `1, 1, 0.5, 0.5, 0, 0, 0`
  - `computeUsedMap`: employee_id null 행은 auth_user_id로 매핑되고, 매핑되지 않는 행은 건너뜁니다.
  - `computeRemaining(16,13)=3`, `computeRemaining(15,16)=0`.
  - `isEmployed`: resign_date가 null이면 true, `2026-02-28`이면 false(최현아 님 사례), 오늘과 같은 날이면 false, 이후면 true.
  - `calcCompanyLeaveDays('2024-03-02', 2026, 경력시작 2020/2023/2024)` = 17 / 16 / 15. 0단계에서 본 김영각·나현우·고한결 님의 부여일과 같습니다.
  - `addDaysYMD`: 2026-12-15 +10일 = 2026-12-25, 연말 넘김 2026-12-25 +7일 = 2027-01-01, 윤년 2028-02-25 +4일 = 2028-02-29.
  - 1차·2차 본문에 필수 문구가 모두 들어가 있습니다. 2026-12-22는 (화)로 표시됩니다.
- **화면에서 확인할 항목:** 로컬에서 `npm run dev` 후 ADMIN으로 로그인 → 인사/급여 → 📨 연차촉진 → 2026년을 선택합니다.
  - 기대값(부여/사용/잔여): 고한결 15/15/0, 김영각 17/17/0, 나미영 15/14/1, 나현우 16/13/3, 조은미 16/16/0.
  - 강미라·조대성(leave_exempt)과 최현아(퇴사)는 표에 없어야 합니다.
  - 마이그레이션 전이므로 노란 "촉진 통보 기록 조회 실패" 안내가 뜨고, 발송·확인 칸은 "-"로 나와야 정상입니다.

### 3. `git diff --stat`
```
 app/admin/hr/hr-client.tsx | 5 ++++-
 1 file changed, 4 insertions(+), 1 deletion(-)
```

`hr-client.tsx` 전체 diff:
```diff
diff --git a/app/admin/hr/hr-client.tsx b/app/admin/hr/hr-client.tsx
index 693d7507..101500da 100644
--- a/app/admin/hr/hr-client.tsx
+++ b/app/admin/hr/hr-client.tsx
@@ -7,8 +7,9 @@ import EmployeesPage from "@/app/admin/employees/page";
 import PayrollPage from "@/app/admin/payroll/page";
 import OfficeLocationClient from "@/app/admin/office-location/office-location-client";
 import AttendanceAdminClient from "@/app/admin/attendance/attendance-admin-client";
+import LeavePromotionTab from "@/app/admin/hr/LeavePromotionTab";
 
-type Tab = "EMPLOYEES" | "PAYROLL" | "OFFICE" | "ATTENDANCE";
+type Tab = "EMPLOYEES" | "PAYROLL" | "OFFICE" | "ATTENDANCE" | "LEAVE_PROMO";
 
 export default function HRClient() {
   const searchParams = useSearchParams();
@@ -55,6 +56,7 @@ export default function HRClient() {
     { key: "PAYROLL",   label: "💰 급여관리" },
     { key: "OFFICE",    label: "📍 회사위치" },
     { key: "ATTENDANCE",label: "🕐 출퇴근" },
+    { key: "LEAVE_PROMO", label: "📨 연차촉진" },
   ];
 
   return (
@@ -117,6 +119,7 @@ export default function HRClient() {
       {tab === "PAYROLL"   && <PayrollPage />}
       {tab === "OFFICE"    && <OfficeLocationClient />}
       {tab === "ATTENDANCE" && <AttendanceAdminClient />}
+      {tab === "LEAVE_PROMO" && <LeavePromotionTab />}
     </>
   );
 }
\ No newline at end of file
```

### 4. 새로 만든 파일
- `lib/leave/calcRemaining.ts`
- `lib/leave/promotionTemplate.ts`
- `app/admin/hr/LeavePromotionTab.tsx`
- `report_leave_promotion_step2.md` (이 보고서)

### 참고: 현재 git status (커밋하지 않음)
```
 M app/admin/hr/hr-client.tsx
?? app/admin/hr/LeavePromotionTab.tsx
?? lib/leave/
?? report_leave_promotion.md
?? report_leave_promotion_step1.md
?? supabase/migrations_draft/
```
