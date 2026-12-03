-- Rollback de 0015 · Inscripciones individuales.
-- Quita lo agregado por la migración. NO borra asistentes ni los vínculos
-- tickets.attendee_id ya creados (son datos de compradores): solo desactiva el
-- vínculo automático y elimina las columnas/objetos nuevos.
-- ADVERTENCIA: eliminar ticket_number pierde los números ya mostrados en boletos/PDF.

drop function if exists public.rename_ticket_attendee(uuid, text, text);
drop table if exists public.ticket_audit_log;
drop trigger if exists orders_link_attendees on public.orders;
drop function if exists public.orders_link_attendees_trg();
drop function if exists public.link_order_attendees(uuid);
drop index if exists public.orders_manage_token_key;
-- manage_token se conserva (columna previa a 0015; los enlaces enviados siguen siendo útiles).
drop index if exists public.tickets_ticket_number_key;
alter table public.tickets drop column if exists ticket_number;
drop function if exists public.gen_ticket_number();
drop index if exists public.tickets_attendee_id_key;
drop index if exists public.attendees_order_position_key;
drop index if exists public.attendees_order_id_idx;
alter table public.attendees
  drop column if exists ticket_type_id,
  drop column if exists position,
  drop column if exists created_at,
  drop column if exists updated_at;
