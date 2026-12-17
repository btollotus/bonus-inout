# 연차 사용촉진 기능 — 1단계 사전 보고

- 작성일: 2026-12-15 (KST)
- 이번 작업에서 DB 조회·실행: 없음 (service_role 키로 PostgREST 호출하지 않음)
- 앱 코드 변경: 없음 (2~4단계 미착수)
- 새로 만든 파일: `supabase/migrations_draft/leave_promotion_notices.sql`(실행 안 함), 이 보고서

## 확정된 결정 사항 (0단계 검토 결과)

1. 2026년은 테스트용으로만 사용하고, 실제 운영은 2027년부터 합니다.
2. 잔여일은 `total_granted − leave_requests 가중합계`로 계산합니다(기존 화면과 같은 계산식).
   - 계산식은 새 공통 함수(예: `lib/leave/calcRemaining.ts`)로 분리해 새 기능에서만 씁니다.
   - 기존 화면(`app/leave/page.tsx`, `app/admin/employees/page.tsx`)은 수정하지 않습니다.
3. 재직 판정은 `resign_date IS NULL OR resign_date > todayKST()`로 합니다. `is_active`는 쓰지 않습니다.
4. DB 마이그레이션은 직접 실행하지 않고 SQL 파일만 작성합니다.

## A. 개발 환경 연결 상태

| 항목 | 결과 |
|---|---|
| `git config user.name` | btollotus |
| `git config user.email` | btollotus@gmail.com |
| `gh auth status` | github.com에 `btollotus` 계정으로 로그인됨(keyring). 프로토콜 https, 권한 범위 gist, read:org, repo, workflow |
| `git remote -v` | origin = https://github.com/btollotus/bonus-inout.git (fetch/push) |
| `vercel whoami` | 미연결 (CLI 59.3.0은 설치되어 있으나 로그아웃 상태. 로그인 시도하지 않음) |

## B. 기존 잔여일 계산의 status 필터 여부

**결론: 기존 잔여일 계산 코드는 `leave_requests.status`를 전혀 필터링하지 않습니다.** REJECTED·PENDING·APPROVED를 구분하지 않고 해당 연도 행을 모두 합산합니다.

| 위치 | 조회 | status 필터 |
|---|---|---|
| `app/leave/page.tsx:506` (ADMIN 전체 현황 `fetchAllBalances`, 합산 517행) | `select('user_id, leave_type')` + leave_date 연도 범위 | 없음 |
| `app/leave/page.tsx:574` (SUBADMIN·USER 읽기전용 `fetchAllBalancesReadOnly`, 합산 585행) | 같음 | 없음 |
| `app/leave/page.tsx:675` (내 잔여일, 합산 679행) | `select('*')` + user_id, 연도는 `leave_date.startsWith(year)`로 거름 | 없음 |
| `app/admin/employees/page.tsx:224` (직원관리 연차 카드, 합산 234행. 커밋 02ddc29 반영) | `select('employee_id, user_id, leave_type')` + 연도 범위 | 없음 |

**참고 사항**
- **취소는 행 삭제로 처리됩니다.** `app/leave/page.tsx:778`과 `784`에서 `delete().eq('id', id)`를 실행합니다. 따라서 CANCELLED 상태는 존재하지 않고, 취소된 신청은 합산에서 자연스럽게 빠집니다.
- **반려 처리는 `app/admin/leave-status/page.tsx`에만 있습니다.** 171행에서 소문자 `'rejected'`로 저장하고, 147행에서 `'rejected'`를 제외하고 합산합니다. 이 화면은 메뉴 링크가 없어 사용되지 않습니다(0단계 보고 참고). 0단계 조회 당시 2026년 신청 132건은 모두 `PENDING`이었습니다.
- **새 공통 함수의 동작 방침:** 기존과 똑같이 status를 필터링하지 않습니다.
  - 가중치: ANNUAL·FRIDAY_OFF는 1일, HALF_AM·HALF_PM은 0.5일, 그 외는 0일. `leave_type`은 대문자로 바꿔 비교합니다.
  - 기간: `leave_date`가 `${year}-01-01`부터 `${year}-12-31`까지인 행.
  - 직원 매핑: `employee_id`를 쓰고, null이면 `user_id → employees.auth_user_id`로 찾습니다.
  - 잔여일: `max(0, total_granted − 합계)`.
  - `total_granted`는 `leave_balance`(해당 연도) 값을 쓰고, 행이 없으면 `calcCompanyLeaveDays`와 같은 규칙으로 계산합니다.
  - 기존 `calcCompanyLeaveDays`는 두 페이지 안에 함수로 정의되어 있어 import할 수 없습니다. 그래서 새 파일에 같은 내용을 복사하고, 기존 파일은 건드리지 않습니다.

## C. 마이그레이션 SQL 초안

파일: `supabase/migrations_draft/leave_promotion_notices.sql` (**실행하지 않음**)

**포함 내용**
- 지시서에 있는 테이블 정의 전체: 컬럼, `stage in (1,2)` 제약, `confirm_token unique`, `unique (employee_id, leave_year, stage, sent_at)`.
- RLS를 켜고, `authenticated` 역할에 ADMIN 전용 SELECT·INSERT·UPDATE 정책 3개를 둡니다.
  - 판정 조건: `exists (select 1 from public.user_roles where user_id = (select auth.uid()) and role = 'ADMIN')`.
  - `service_role`은 RLS를 우회하므로, 직원 확인 처리는 서버 API에서만 합니다.
- 전체를 `begin; … commit;`으로 묶었습니다.

**지시서에 없지만 추가한 부분 (검토 요청)**
1. **권한 회수 범위:** `revoke all ... from anon, authenticated, service_role`. Supabase 기본 권한은 새 테이블에 세 역할 모두 ALL(DELETE·TRUNCATE 포함)을 줍니다. anon만 회수하면 authenticated와 service_role에 DELETE가 남습니다. 그래서 세 역할 모두 회수한 뒤 SELECT·INSERT·UPDATE만 다시 부여했습니다.
2. **상태값 제약:** `send_status`에 `check (send_status in ('pending','sent','failed'))`를 추가했습니다.
3. **인덱스:** `(employee_id, leave_year)` 인덱스를 추가했습니다(화면 조회용).
4. **테이블 설명:** 테이블 comment를 추가했습니다.

**"user_roles의 기존 RLS 정책과 같은 패턴"은 확인하지 못했습니다.** 지시 D에 따라 DB를 조회하지 않았고, 저장소에도 해당 정책 SQL이 없습니다. `supabase/migrations`에는 `20260208022731_accounting_core.sql` 하나뿐이고 user_roles나 policy 관련 내용이 없습니다.
- 코드에서 찾은 단서는 `app/calendar/calendar-client.tsx:93`의 `supabase.rpc("is_admin", { p_uid: uid })` 하나입니다. DB에 `is_admin(p_uid uuid)` 함수가 있는 것으로 보이지만 정의는 확인하지 않았습니다.
- 아래 쿼리 결과를 보고 정책을 `is_admin()` 방식으로 바꿀지 결정해야 합니다.
- **주의:** user_roles에 "본인 행 SELECT" 정책이 없으면, 위 `exists` 서브쿼리가 아무 행도 읽지 못해 ADMIN도 접근할 수 없게 됩니다.

## 실행 전 확인 쿼리 (SQL Editor에서 직접 실행)

```sql
-- 1) user_roles 의 RLS 활성화 여부와 정책
select relrowsecurity, relforcerowsecurity
from pg_class where oid = 'public.user_roles'::regclass;

select policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename = 'user_roles';

-- 2) is_admin 함수 정의 (calendar-client.tsx 에서 사용 중)
select p.oid::regprocedure, p.prosecdef as security_definer, pg_get_functiondef(p.oid)
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname = 'is_admin';

-- 3) 새 테이블 이름 충돌 여부
select to_regclass('public.leave_promotion_notices');

-- 4) leave_requests.status 실제 값 분포 (B 항목 확인용)
select status, count(*) from public.leave_requests group by status order by 2 desc;

-- 5) leave_type enum 값 목록 (가중치 매핑 확인용)
select unnest(enum_range(null::public.leave_type));
```

## 실행 후 확인 쿼리 (마이그레이션 적용 후)

```sql
-- 권한: DELETE/TRUNCATE 없음, anon 없음 확인
select grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'leave_promotion_notices'
order by grantee, privilege_type;

-- RLS와 정책
select relrowsecurity from pg_class where oid = 'public.leave_promotion_notices'::regclass;
select policyname, cmd, roles, qual, with_check
from pg_policies where schemaname = 'public' and tablename = 'leave_promotion_notices';
```

실행 후 Supabase 대시보드의 Advisors → Security에서 Errors가 0건인지 확인합니다.

## 다음 단계 (승인 대기)

- [ ] 위 "실행 전 확인 쿼리" 1·2번 결과에 따라 RLS 정책 방식을 확정합니다(`exists` 서브쿼리 또는 `is_admin()`).
- [ ] SQL 초안을 승인받으면 사용자가 직접 실행합니다.
- [ ] 그 뒤 2단계(관리자 화면)와 공통 함수(`lib/leave/calcRemaining.ts`) 작성을 시작합니다.
