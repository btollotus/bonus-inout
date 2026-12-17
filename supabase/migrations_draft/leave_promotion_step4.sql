-- supabase/migrations_draft/leave_promotion_step4.sql
-- 연차 사용촉진 4단계: 2차 사용일 지정 통보 (근로기준법 제61조 제1항 제2호) — 컬럼 추가만
-- ※ 초안(draft) — 실행하지 않음.
-- ※ 선행 조건: leave_promotion_notices.sql, leave_promotion_step3.sql 적용 완료.
-- 권한·RLS 정책은 변경하지 않는다 (3단계 상태 유지: authenticated=SELECT(ADMIN RLS), service_role=SELECT/INSERT/UPDATE, DELETE 없음).
-- 새 컬럼은 테이블 단위 GRANT 를 그대로 따르므로 별도 GRANT 불필요.

begin;

alter table public.leave_promotion_notices
  add column designated_plan  jsonb,     -- 2차: [{"date":"YYYY-MM-DD","unit":"FULL"|"AM"|"PM"}]
  add column designated_days  numeric,   -- 2차: 지정 합계
  add column stage1_notice_id uuid references public.leave_promotion_notices(id), -- 2차가 근거로 하는 1차 통보(체인에서 도달한 행)
  add column unassigned_days  numeric;   -- 2차 발송 시점의 미지정 일수 스냅샷

-- 기존 designated_dates(date[]) 는 designated_plan 의 날짜만 함께 채운다(서버 코드에서 기록, 조회 편의).

comment on column public.leave_promotion_notices.designated_plan  is '2차: 회사 지정 사용일 [{"date","unit":FULL|AM|PM}]';
comment on column public.leave_promotion_notices.designated_days  is '2차: 회사 지정 합계 일수';
comment on column public.leave_promotion_notices.stage1_notice_id is '2차: 근거 1차 통보 (체인에서 가장 먼저 도달한 행)';
comment on column public.leave_promotion_notices.unassigned_days  is '2차: 발송 시점 미지정 일수 스냅샷 (잔여 − 직원 지정)';

create index leave_promotion_notices_stage1_idx
  on public.leave_promotion_notices (stage1_notice_id);

commit;
