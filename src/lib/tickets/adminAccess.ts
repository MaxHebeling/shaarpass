/**
 * Autorización del lado del servidor para la gestión de asistentes en el
 * dashboard. Consultar/exportar: cualquier miembro del org (scanner incluido,
 * igual que el CSV actual). Corregir nombres / reenviar boletos: owner, admin o staff.
 */
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

export const EDITOR_ROLES = ["owner", "admin", "staff"] as const;

export type AccessResult =
  | { ok: true; userId: string; role: string; canEdit: boolean; orgId: string; eventId: string }
  | { ok: false; status: 401 | 403 | 404; error: string };

export async function eventAccess(eventId: string): Promise<AccessResult> {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return { ok: false, status: 401, error: "No autenticado" };
  const admin = createAdminClient();
  const { data: ev } = await admin.from("events").select("id, org_id").eq("id", eventId).maybeSingle();
  if (!ev) return { ok: false, status: 404, error: "Evento no encontrado" };
  const { data: m } = await admin.from("org_members").select("role").eq("org_id", ev.org_id).eq("user_id", user.id).maybeSingle();
  if (!m) return { ok: false, status: 403, error: "No autorizado" };
  const role = m.role as string;
  return { ok: true, userId: user.id, role, canEdit: (EDITOR_ROLES as readonly string[]).includes(role), orgId: ev.org_id, eventId: ev.id };
}

export async function ticketAccess(ticketId: string): Promise<AccessResult & { orderId?: string }> {
  const admin = createAdminClient();
  const { data: t } = await admin.from("tickets").select("id, event_id, order_id").eq("id", ticketId).maybeSingle();
  if (!t) return { ok: false, status: 404, error: "Boleto no encontrado" };
  const a = await eventAccess(t.event_id);
  return a.ok ? { ...a, orderId: t.order_id } : a;
}
