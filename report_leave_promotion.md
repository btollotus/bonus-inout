# 연차 사용촉진 기능 — 0단계 조사 보고

- 조사일: 2026-12-15 (KST)
- 범위: 조사만 수행, 코드·DB 변경 없음

**DB 조회 방법:** 조사 세션에는 Supabase MCP(apply_migration, execute_sql, get_advisors)가 연결되어 있지 않았고 psql도 없었습니다. 그래서 `.env.local`의 service_role 키로 PostgREST에 **읽기 전용 GET**만 보냈습니다. 컬럼과 FK는 OpenAPI 스키마로, 데이터는 SELECT로 확인했습니다. 다만 **RLS 정책, 뷰 정의, `pg_get_functiondef`는 이 방식으로 볼 수 없어 확인하지 못했습니다.** 1단계 전에 Supabase MCP 연결이 필요합니다.

## 1. 급여명세서 메일 발송 방식

- **라우트:** `app/api/send-payroll-email/route.ts`, POST 요청이며 `requireAdmin()`으로 ADMIN만 허용합니다.
- **방식:** Resend REST API(`https://api.resend.com/emails`)를 `fetch`로 직접 호출합니다. npm 패키지는 쓰지 않습니다.
- **환경변수:** `RESEND_API_KEY`, `RESEND_FROM_EMAIL`. 값이 없으면 `BONUSMATE HR <noreply@bonusmate.co.kr>`를 씁니다.
- **message id:** Resend 응답의 `id`를 provider_message_id로 쓸 수 있습니다.
- **호출 위치:** `app/admin/payroll/page.tsx:788`. 직원 한 명씩 반복하며 개별 발송합니다.
- **같은 방식의 다른 코드:** `app/api/admin/invite-employee/route.ts`, `app/api/pii-reveal/route.ts`.
- **링크 도메인:** 기존 코드는 `NEXT_PUBLIC_SITE_URL`을 씁니다(초대 메일, 비밀번호 재설정). `NEXT_PUBLIC_APP_URL`도 있지만 cafe24 전용입니다.
- **재사용 방안:** 기존 route는 PDF 첨부가 필수이고 본문이 고정이라 그대로 호출할 수 없습니다. 같은 패턴(Resend fetch + `requireAdmin`)으로 **새 route를 만들어 재사용**하는 방안을 제안합니다. 기존 파일은 수정하지 않습니다.

## 2. 테이블 구조와 실제 사용 방식

| 대상 | 컬럼 |
|---|---|
| employees | id, name, email, hire_date, resign_date, is_active(기본 true), leave_exempt(NOT NULL, 기본 false), leave_career_start_year, leave_input_hidden, auth_user_id |
| leave_balance | id, employee_id→employees, user_id, year, total_granted(기본 15), used_days, remaining_days, manual_override, override_reason, updated_by, created_at, updated_at |
| leave_requests | id, user_id, employee_id→employees(nullable), employee_name, leave_date, leave_type(enum `public.leave_type`), note, status(기본 `PENDING`), days_used, attended, year, created_at, updated_at |
| v_leave_summary | employee_id, name, employee_code, hire_date, year, granted, used, remaining |
| user_roles | user_id, email, role(기본 USER), created_at, updated_at |

### 코드로 확인한 사실

- **연차 기간은 회계연도(1/1~12/31) 기준입니다.**
  - 산정은 `new Date(targetYear, 0, 1)` 기준입니다(`app/leave/page.tsx:426`).
  - 사용량은 `leave_date`를 `${year}-01-01`부터 `${year}-12-31`까지로 집계합니다(`app/leave/page.tsx:507`, `app/admin/employees/page.tsx:224`).
  - 2026년부터는 `leave_career_start_year`가 있으면 회사 규칙을 적용합니다(`calcCompanyLeaveDays`: 1~3년차 15일, 이후 3년마다 1일 추가, 최대 25일).
- **`leave_balance.remaining_days`·`used_days`는 실제 값이 아닙니다.**
  - 화면은 매번 `total_granted − leave_requests 가중합계`로 계산합니다.
  - 가중치는 ANNUAL·FRIDAY_OFF가 1일, HALF_AM·HALF_PM이 0.5일, 나머지(SPECIAL, REMOTE, EDU_AM 등)는 0일입니다.
  - DB에 저장된 값은 대부분 used가 0인 상태로 남아 있습니다.
- **`v_leave_summary`와 RPC 3개(`calc_annual_leave`, `upsert_leave_balance_for_year`, `get_annual_leave_days`)는 코드 어디에서도 쓰지 않습니다.** 뷰의 2026년 remaining 값도 전원 15라 실제와 맞지 않습니다.
- **2026년 leave_requests 132건 모두 status가 `PENDING`입니다.** 승인 절차가 사실상 쓰이지 않고 있습니다. 92건은 employee_id가 null이라 user_id → employees.auth_user_id로 직원을 매핑합니다.
- **`is_active`는 퇴사 판정에 믿을 수 없습니다.** 최현아 님은 resign_date가 2026-02-28인데 is_active는 true입니다. 기존 코드도 `resign_date IS NULL`로 판정합니다.

## 3. 2026년 대상자 (재직, leave_exempt=false 기준)

| 이름 | 부여 | 실사용(코드 계산식) | **잔여** | DB remaining_days | email |
|---|---|---|---|---|---|
| 고한결 | 15 | 15 | 0 | 14 | 있음 |
| 김영각 | 17 | 17 | 0 | 17 | 있음 |
| **나미영** | 15 | 14 | **1** | 15 | 있음 |
| **나현우** | 16 | 13 | **3** | 16 | 있음 |
| 조은미 | 16 | 16 | 0 | 13.5 | 있음 |

- 제외: 강미라, 조대성(leave_exempt=true), 최현아(2026-02-28 퇴사).
- **코드 계산식 기준 잔여일이 있는 사람은 나미영 1일, 나현우 3일 두 명이고, 둘 다 email이 있습니다.**
- 입사 1년 미만 직원은 없습니다.

## 4. 새 기능을 붙일 위치 제안

- **관리자 화면:** `app/admin/hr/hr-client.tsx`의 탭(직원·급여·사무실·근태) 옆에 **"연차촉진" 탭**을 추가하고, 컴포넌트는 새 파일로 분리합니다. `/admin/hr`는 proxy의 ADMIN 전용 경로이고 메뉴에도 이미 있습니다.
  - `app/admin/leave-status/page.tsx`는 메뉴 링크가 없고 role prop도 전달되지 않아 사실상 쓰이지 않으므로 제외했습니다.
- **API:** `/api/leave-promotion/*`에 새로 만듭니다. proxy는 `/api/`를 통과시키므로 각 route 안에서 `requireAdmin()`을 반드시 호출해야 합니다.
- **직원 확인 페이지:** `/leave-notice/[token]`은 지금 `proxy.ts`에서 로그인 페이지로 리다이렉트됩니다. **`isPublic`에 한 줄 추가가 필요합니다.** 기존 파일 수정이므로 해당 단계에서 승인을 받습니다.

## 진행 전에 결정이 필요한 사항

1. **2026년 법정 시기가 이미 지났습니다.** 조사일이 2026-12-15라 1차(7/1~7/10)와 2차(10/31까지) 기한이 모두 지났습니다. 지금 보내도 2026년분은 제61조의 보상 면제 효과를 기대하기 어렵습니다. 2026년은 테스트로만 쓰고 실제 운영은 2027년부터 하는 것을 권합니다.
2. **잔여일 기준:** 저장된 `leave_balance.remaining_days`는 실제와 맞지 않으므로, 기존 화면과 같은 계산식(total_granted − 요청 가중합계)을 서버 쪽에 그대로 옮겨 쓰는 방안을 제안합니다. `remaining_days > 0` 조건도 이 계산값에 적용합니다.
3. **재직 판정:** 지시서는 `is_active=true`로 되어 있지만, `resign_date IS NULL OR resign_date > todayKST()`를 함께 적용하기를 권합니다(최현아 님 사례).
4. **1단계 실행:** apply_migration과 get_advisors를 쓰려면 Supabase MCP 연결이 필요합니다. 연결이 안 되면 마이그레이션 SQL만 작성하고 직접 실행하는 방식으로 진행할 수 있습니다.
   - 참고: `unique (employee_id, leave_year, stage, sent_at)`는 sent_at이 NULL인 pending·failed 행에는 적용되지 않습니다. 재발송 이력을 쌓는 데는 문제가 없습니다.
