-- ============================================================================
-- 0015 · Inscripciones individuales: un asistente identificado por boleto
-- ============================================================================
-- Una compra (orden, un solo pago) puede tener varios boletos, pero CADA boleto
-- pertenece a una persona con nombre y apellido, con su propio número, QR y
-- registro de asistencia.
--
-- Cambio ADITIVO, sin pérdida de datos y compatible con lo existente:
--   * `attendees` (ya existía, con first_name/last_name) gana ticket_type_id y
--     position: el checkout guarda ahí, ANTES del pago, a cada asistente.
--   * Al pasar la orden a `paid` (trigger en la MISMA transacción que
--     confirm_order_paid), cada boleto emitido se vincula a su asistente.
--     confirm_order_paid NO se modifica: sigue siendo idempotente (una orden ya
--     pagada no vuelve a emitir boletos) y el trigger solo se dispara en la
--     transición pending → paid.
--   * `tickets.ticket_number`: número de boleto único y legible (SP-XXXX-XXXX-XXXX),
--     rellenado también para los boletos ya emitidos.
--   * `orders.manage_token`: enlace seguro de la compra (ver y volver a descargar
--     todos los boletos), rellenado para las órdenes de evento existentes.
--   * Bitácora `ticket_audit_log` + RPC `rename_ticket_attendee` (corrección de
--     nombres por el organizador, con autorización del lado del servidor).
--
-- Rollback: supabase/rollback/0015_individual_attendees_down.sql
-- ============================================================================

-- ─── 1) Asistentes por boleto ────────────────────────────────────────────────
alter table public.attendees
  add column if not exists ticket_type_id uuid references public.ticket_types(id) on delete set null,
  add column if not exists position integer,
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

create index if not exists attendees_order_id_idx on public.attendees (order_id);
-- Un lugar (Boleto 1, 2, 3…) por orden: evita duplicar asistentes en reintentos.
create unique index if not exists attendees_order_position_key
  on public.attendees (order_id, position) where position is not null;
-- Un asistente nunca puede quedar en dos boletos.
create unique index if not exists tickets_attendee_id_key
  on public.tickets (attendee_id) where attendee_id is not null;

-- ─── 2) Número de boleto único ───────────────────────────────────────────────
create or replace function public.gen_ticket_number()
returns text language sql volatile set search_path = public, extensions as $$
  select 'SP-' || upper(substr(h, 1, 4) || '-' || substr(h, 5, 4) || '-' || substr(h, 9, 4))
  from (select encode(extensions.gen_random_bytes(6), 'hex') as h) x;
$$;
revoke all on function public.gen_ticket_number() from public, anon, authenticated;
grant execute on function public.gen_ticket_number() to service_role;

alter table public.tickets add column if not exists ticket_number text;
update public.tickets set ticket_number = public.gen_ticket_number() where ticket_number is null;
alter table public.tickets alter column ticket_number set default public.gen_ticket_number();
alter table public.tickets alter column ticket_number set not null;
create unique index if not exists tickets_ticket_number_key on public.tickets (ticket_number);

-- ─── 3) Enlace seguro de la compra ───────────────────────────────────────────
update public.orders
   set manage_token = encode(extensions.gen_random_bytes(24), 'hex')
 where manage_token is null and event_id is not null;
create unique index if not exists orders_manage_token_key
  on public.orders (manage_token) where manage_token is not null;

-- ─── 4) Vincular boletos ↔ asistentes al confirmar el pago ───────────────────
-- Empareja, por tipo de boleto y en orden, los boletos sin asistente con los
-- asistentes registrados en el checkout que aún no tienen boleto. Una segunda
-- pasada (sin tipo) cubre casos donde el tipo del boleto emitido difiere del
-- solicitado (p. ej. zonas de mapa). Idempotente: nunca re-vincula.
create or replace function public.link_order_attendees(p_order uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare v_n integer := 0; v_c integer; r record;
begin
  for r in
    with t as (
      select id, ticket_type_id,
             row_number() over (partition by ticket_type_id order by created_at, id) as rn
      from public.tickets where order_id = p_order and attendee_id is null
    ), a as (
      select x.id, x.ticket_type_id,
             row_number() over (partition by x.ticket_type_id order by x.position nulls last, x.created_at, x.id) as rn
      from public.attendees x
      where x.order_id = p_order and x.ticket_type_id is not null
        and not exists (select 1 from public.tickets k where k.attendee_id = x.id)
    )
    select t.id as tid, a.id as aid from t join a on a.ticket_type_id = t.ticket_type_id and a.rn = t.rn
  loop
    update public.tickets set attendee_id = r.aid where id = r.tid and attendee_id is null;
    get diagnostics v_c = row_count; v_n := v_n + v_c;
  end loop;

  for r in
    with t as (
      select id, row_number() over (order by created_at, id) as rn
      from public.tickets where order_id = p_order and attendee_id is null
    ), a as (
      select x.id, row_number() over (order by x.position nulls last, x.created_at, x.id) as rn
      from public.attendees x
      where x.order_id = p_order and x.position is not null
        and not exists (select 1 from public.tickets k where k.attendee_id = x.id)
    )
    select t.id as tid, a.id as aid from t join a on a.rn = t.rn
  loop
    update public.tickets set attendee_id = r.aid where id = r.tid and attendee_id is null;
    get diagnostics v_c = row_count; v_n := v_n + v_c;
  end loop;
  return v_n;
end $$;
revoke all on function public.link_order_attendees(uuid) from public, anon, authenticated;
grant execute on function public.link_order_attendees(uuid) to service_role;

create or replace function public.orders_link_attendees_trg()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'paid' and old.status is distinct from 'paid' then
    perform public.link_order_attendees(new.id);
  end if;
  return new;
end $$;
revoke all on function public.orders_link_attendees_trg() from public, anon, authenticated;

drop trigger if exists orders_link_attendees on public.orders;
create trigger orders_link_attendees after update of status on public.orders
  for each row execute function public.orders_link_attendees_trg();

-- ─── 5) Bitácora de modificaciones ───────────────────────────────────────────
create table if not exists public.ticket_audit_log (
  id         uuid primary key default gen_random_uuid(),
  ticket_id  uuid not null references public.tickets(id) on delete cascade,
  event_id   uuid not null,
  org_id     uuid not null,
  actor_id   uuid,
  action     text not null check (action in ('rename_attendee', 'resend_ticket')),
  before     jsonb,
  after      jsonb,
  created_at timestamptz not null default now()
);
create index if not exists ticket_audit_log_ticket_idx on public.ticket_audit_log (ticket_id, created_at desc);
alter table public.ticket_audit_log enable row level security;
drop policy if exists ticket_audit_log_member_read on public.ticket_audit_log;
create policy ticket_audit_log_member_read on public.ticket_audit_log for select
  using (public.is_org_member(org_id, array['owner', 'admin', 'staff']));
revoke all on table public.ticket_audit_log from anon, authenticated;
grant select on table public.ticket_audit_log to authenticated;
grant all on table public.ticket_audit_log to service_role;

-- ─── 6) Corregir el nombre del asistente de un boleto ────────────────────────
-- Solo owner/admin/staff del org del evento (no scanner). Valida en servidor,
-- bloquea la fila del boleto y deja registro en la bitácora.
create or replace function public.rename_ticket_attendee(p_ticket uuid, p_first_name text, p_last_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_first text := btrim(coalesce(p_first_name, ''));
  v_last  text := btrim(coalesce(p_last_name, ''));
  v_t record; v_org uuid; v_att uuid; v_before jsonb;
begin
  if v_first = '' or v_last = '' then
    raise exception 'Nombre(s) y apellido(s) son obligatorios' using errcode = '22023';
  end if;
  if length(v_first) > 60 or length(v_last) > 60 then
    raise exception 'Nombre o apellido demasiado largo' using errcode = '22023';
  end if;

  select t.id, t.order_id, t.event_id, t.ticket_type_id, t.attendee_id, t.status
    into v_t from public.tickets t where t.id = p_ticket for update;
  if not found then raise exception 'Boleto no encontrado' using errcode = 'no_data_found'; end if;
  select org_id into v_org from public.events where id = v_t.event_id;
  if v_org is null or not public.is_org_member(v_org, array['owner', 'admin', 'staff']) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;
  if v_t.status in ('void', 'refunded') then
    raise exception 'El boleto está anulado o reembolsado' using errcode = '22023';
  end if;

  if v_t.attendee_id is null then
    insert into public.attendees (order_id, ticket_type_id, first_name, last_name)
    values (v_t.order_id, v_t.ticket_type_id, v_first, v_last) returning id into v_att;
    update public.tickets set attendee_id = v_att where id = v_t.id;
  else
    v_att := v_t.attendee_id;
    select jsonb_build_object('first_name', first_name, 'last_name', last_name) into v_before
      from public.attendees where id = v_att;
    update public.attendees set first_name = v_first, last_name = v_last, updated_at = now() where id = v_att;
  end if;

  insert into public.ticket_audit_log (ticket_id, event_id, org_id, actor_id, action, before, after)
  values (v_t.id, v_t.event_id, v_org, auth.uid(), 'rename_attendee', v_before,
          jsonb_build_object('first_name', v_first, 'last_name', v_last));
  return v_att;
end $$;
revoke all on function public.rename_ticket_attendee(uuid, text, text) from public, anon;
grant execute on function public.rename_ticket_attendee(uuid, text, text) to authenticated, service_role;
