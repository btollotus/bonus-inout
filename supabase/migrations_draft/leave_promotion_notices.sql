-- supabase/migrations_draft/leave_promotion_notices.sql
-- 연차 사용촉진(근로기준법 제61조) 통보 기록 테이블
-- ※ 초안(draft) — 아직 실행하지 않음. 실행 전 report_leave_promotion_step1.md 의 "실행 전 확인 쿼리" 결과를 먼저 확인할 것.
-- created_at 은 DB default(now())로만 채운다 (코드에서 입력 금지).

begin;

create table public.leave_promotion_notices (
  id                    uuid primary key default gen_random_uuid(),
  employee_id           uuid not null references public.employees(id),
  leave_year            integer not null,                          -- 대상 연차 연도
  stage                 smallint not null check (stage in (1, 2)), -- 1=사용시기 지정 촉구, 2=회사 사용일 지정 통보
  remaining_days        numeric not null,                          -- 발송 시점 잔여일 스냅샷
  reply_deadline        date,                                      -- 1차: 발송일+10일 (KST)
  designated_dates      date[],                                    -- 2차: 회사가 지정한 사용일
  email_to              text not null,
  email_subject         text not null,
  email_body            text not null,                             -- 실제 발송 본문 전체 보관(증빙)
  sent_at               timestamptz,                               -- 발송 성공 시각(서버에서 now())
  send_status           text not null default 'pending'
                        check (send_status in ('pending', 'sent', 'failed')),
  send_error            text,
  provider_message_id   text,                                      -- Resend 응답 id
  confirm_token         text not null unique,                      -- crypto.randomBytes(32) hex
  confirmed_at          timestamptz,
  confirmed_ip          text,
  confirmed_user_agent  text,
  employee_reply        text,                                      -- 1차에 대한 직원의 사용계획 회신(선택)
  sent_by               text,                                      -- 발송한 관리자
  created_at            timestamptz default now(),
  unique (employee_id, leave_year, stage, sent_at)
);

comment on table public.leave_promotion_notices is
  '연차 사용촉진(근로기준법 제61조) 1차 촉구/2차 지정 통보 발송·확인 기록. 증빙 보존을 위해 DELETE 권한 없음.';

create index leave_promotion_notices_emp_year_idx
  on public.leave_promotion_notices (employee_id, leave_year);

-- ── 권한 ──────────────────────────────────────────────
-- Supabase 기본 권한(default privileges)은 새 테이블에 anon/authenticated/service_role 모두 ALL(DELETE·TRUNCATE 포함)을 준다.
-- 따라서 세 역할 모두 먼저 회수한 뒤 필요한 권한만 다시 부여한다.
revoke all on public.leave_promotion_notices from anon, authenticated, service_role;
grant select, insert, update on public.leave_promotion_notices to authenticated, service_role;
-- DELETE/TRUNCATE 는 어느 역할에도 부여하지 않음 (증빙 보존)

-- ── RLS ──────────────────────────────────────────────
alter table public.leave_promotion_notices enable row level security;

-- ADMIN 전용 (user_roles 기준). 직원 확인 처리는 서버 API(service_role, RLS 우회)로만 수행.
create policy leave_promotion_notices_admin_select
  on public.leave_promotion_notices
  for select
  to authenticated
  using (
    exists (
      select 1 from public.user_roles ur
      where ur.user_id = (select auth.uid()) and ur.role = 'ADMIN'
    )
  );

create policy leave_promotion_notices_admin_insert
  on public.leave_promotion_notices
  for insert
  to authenticated
  with check (
    exists (
      select 1 from public.user_roles ur
      where ur.user_id = (select auth.uid()) and ur.role = 'ADMIN'
    )
  );

create policy leave_promotion_notices_admin_update
  on public.leave_promotion_notices
  for update
  to authenticated
  using (
    exists (
      select 1 from public.user_roles ur
      where ur.user_id = (select auth.uid()) and ur.role = 'ADMIN'
    )
  )
  with check (
    exists (
      select 1 from public.user_roles ur
      where ur.user_id = (select auth.uid()) and ur.role = 'ADMIN'
    )
  );

commit;
