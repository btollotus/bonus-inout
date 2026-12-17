-- supabase/migrations_draft/leave_promotion_step3.sql
-- 연차 사용촉진 3단계: 도달(수령) 기록, 직원 사용계획, PIN 시도 기록, 권한 재설정
-- ※ 초안(draft) — 실행하지 않음.
-- ※ 선행 조건: supabase/migrations_draft/leave_promotion_notices.sql 이 먼저 적용되어 있어야 함.
-- created_at / submitted_at 은 DB default(now())로만 채운다 (코드에서 입력 금지).

begin;

-- ═════════════════════════════════════════════════════
-- 1) leave_promotion_notices 컬럼 추가
-- ═════════════════════════════════════════════════════
alter table public.leave_promotion_notices
  add column mode text not null default 'legal' check (mode in ('legal', 'test')),
  add column received_at timestamptz,          -- 입증 가능한 도달 시각 (PIN 확인 또는 종이 교부)
  add column received_via text check (received_via in ('pin_confirm', 'paper')),
  add column paper_delivered_at timestamptz,
  add column paper_delivered_by text,
  add column paper_note text,
  add column parent_notice_id uuid references public.leave_promotion_notices(id); -- 재발송 시 최초 통보

-- reply_deadline 은 발송 시 채우지 않고, 도달 확정 시 서버에서 계산해 채운다 (컬럼 변경 없음).

comment on column public.leave_promotion_notices.mode is 'legal=법정 통보, test=테스트(test_email로만 발송, 법정 집계 제외)';
comment on column public.leave_promotion_notices.received_at is '입증 가능한 도달 시각 — PIN 수령 확인 또는 종이 교부 시각';
comment on column public.leave_promotion_notices.parent_notice_id is '재발송 행이 가리키는 최초 통보 행';

create index leave_promotion_notices_parent_idx
  on public.leave_promotion_notices (parent_notice_id);

-- ═════════════════════════════════════════════════════
-- 2) leave_promotion_replies — 직원 사용계획 (추가만 허용, 수정·삭제 없음)
-- ═════════════════════════════════════════════════════
create table public.leave_promotion_replies (
  id             uuid primary key default gen_random_uuid(),
  notice_id      uuid not null references public.leave_promotion_notices(id),
  employee_id    uuid not null references public.employees(id),
  plan           jsonb not null,               -- [{"date":"YYYY-MM-DD","unit":"FULL"|"AM"|"PM"}]
  plan_days      numeric not null,
  submitted_via  text check (submitted_via in ('link', 'admin_entry')),
  note           text,
  submitted_at   timestamptz default now(),
  created_at     timestamptz default now()
);

comment on table public.leave_promotion_replies is
  '연차 사용촉진 1차 통보에 대한 직원 사용계획. 추가만 허용(이력 보존). 같은 통보에 여러 건이면 가장 최근 제출이 현재 계획.';

create index leave_promotion_replies_notice_idx
  on public.leave_promotion_replies (notice_id, submitted_at desc);

-- ═════════════════════════════════════════════════════
-- 3) leave_notice_pin_attempts — 공개 확인 페이지 PIN 시도 기록 (연속 실패 차단용)
--    app/api/pii-reveal/route.ts 의 pii_access_logs 방식(10분 내 마지막 성공 이후 5회 실패 시 차단)과 동일하게 사용
-- ═════════════════════════════════════════════════════
create table public.leave_notice_pin_attempts (
  id           uuid primary key default gen_random_uuid(),
  notice_id    uuid not null references public.leave_promotion_notices(id),
  employee_id  uuid not null references public.employees(id),
  action       text not null check (action in ('confirm', 'reply')),
  result       text not null check (result in ('OK', 'WRONG_PIN', 'NOT_SET', 'LOCKED', 'ERROR')),
  ip           text,
  user_agent   text,
  created_at   timestamptz not null default now()
);

create index leave_notice_pin_attempts_emp_time_idx
  on public.leave_notice_pin_attempts (employee_id, created_at desc);

-- ═════════════════════════════════════════════════════
-- 4) 권한 — 모든 쓰기는 서버 API(service_role)에서만. DELETE/TRUNCATE 는 어느 역할에도 없음.
-- ═════════════════════════════════════════════════════

-- 4-1) leave_promotion_notices: 1단계의 authenticated INSERT/UPDATE 정책·권한 제거
drop policy if exists leave_promotion_notices_admin_insert on public.leave_promotion_notices;
drop policy if exists leave_promotion_notices_admin_update on public.leave_promotion_notices;

revoke all on public.leave_promotion_notices from anon, authenticated, service_role;
grant select on public.leave_promotion_notices to authenticated;
grant select, insert, update on public.leave_promotion_notices to service_role;
-- (기존 leave_promotion_notices_admin_select 정책은 유지: ADMIN 만 SELECT)

-- 4-2) leave_promotion_replies
revoke all on public.leave_promotion_replies from anon, authenticated, service_role;
grant select on public.leave_promotion_replies to authenticated;
grant select, insert on public.leave_promotion_replies to service_role;

alter table public.leave_promotion_replies enable row level security;

create policy leave_promotion_replies_admin_select
  on public.leave_promotion_replies
  for select
  to authenticated
  using (
    exists (
      select 1 from public.user_roles ur
      where ur.user_id = (select auth.uid()) and ur.role = 'ADMIN'
    )
  );

-- 4-3) leave_notice_pin_attempts
revoke all on public.leave_notice_pin_attempts from anon, authenticated, service_role;
grant select on public.leave_notice_pin_attempts to authenticated;
grant select, insert on public.leave_notice_pin_attempts to service_role;

alter table public.leave_notice_pin_attempts enable row level security;

create policy leave_notice_pin_attempts_admin_select
  on public.leave_notice_pin_attempts
  for select
  to authenticated
  using (
    exists (
      select 1 from public.user_roles ur
      where ur.user_id = (select auth.uid()) and ur.role = 'ADMIN'
    )
  );

-- ═════════════════════════════════════════════════════
-- 5) 로그인 없는 확인 페이지용 PIN 확인 함수 (service_role 전용)
--    기존 public.verify_employee_pin 은 auth.uid() IS NULL 이면 예외를 던지므로 서버(service_role)에서 쓸 수 없다.
--    기존 함수는 report-client.tsx, discard-client.tsx, pii-reveal 에서 사용 중이라 수정하지 않는다.
--    반환값·비교 로직은 기존 함수와 동일: 'NOT_FOUND' / 'NOT_SET' / 'OK' / 'WRONG'
-- ═════════════════════════════════════════════════════
create or replace function public.verify_employee_pin_server(p_employee_id uuid, p_pin text)
returns text
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  v_pin text;
  v_found boolean;
begin
  select true, e.pin into v_found, v_pin from public.employees e where e.id = p_employee_id;
  if v_found is null then return 'NOT_FOUND'; end if;
  if v_pin is null or v_pin = '' then return 'NOT_SET'; end if;
  if p_pin is not null and v_pin = p_pin then return 'OK'; end if;
  return 'WRONG';
end
$$;
revoke all on function public.verify_employee_pin_server(uuid, text) from public, anon, authenticated;
grant execute on function public.verify_employee_pin_server(uuid, text) to service_role;

commit;
