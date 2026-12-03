import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { attendeeDisplayName } from "@/lib/ticketing/attendees";

export const runtime = "nodejs";

/** Búsqueda manual de asistentes (nombre del asistente o comprador, correo, teléfono, N.º de boleto). */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const token = url.searchParams.get("token");
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!token) return NextResponse.json({ error: "falta token" }, { status: 400 });
  if (q.length < 2) return NextResponse.json({ results: [] });
  const db = createAdminClient();

  const { data: sessRows } = await db.rpc("staff_session", { p_token: token });
  const sess = Array.isArray(sessRows) ? sessRows[0] : sessRows;
  if (!sess || sess.revoked || sess.expired) return NextResponse.json({ error: "sesión inválida" }, { status: 403 });
  const eventId = sess.event_id;

  // Sanea caracteres con significado en PostgREST `.or()` ( , ( ) . * ) además de los
  // comodines ilike ( % _ ) → evita inyección de filtros en la búsqueda.
  const safe = q.replace(/[%_,().*]/g, "").trim();
  if (safe.length < 2) return NextResponse.json({ results: [] });
  const like = `%${safe}%`;
  // Órdenes que coinciden por nombre/correo/teléfono.
  const { data: ords } = await db
    .from("orders")
    .select("id")
    .eq("event_id", eventId)
    .or(`buyer_name.ilike.${like},buyer_email.ilike.${like},buyer_phone.ilike.${like}`)
    .limit(25);
  const orderIds = (ords ?? []).map((o) => o.id);

  // Asistentes por nombre: cada palabra debe aparecer en nombre o apellido.
  const words = safe.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  const longest = words.reduce((a, b) => (b.length > a.length ? b : a), "");
  let attendeeIds: string[] = [];
  if (longest) {
    const { data: atts } = await db
      .from("attendees")
      .select("id, first_name, last_name, orders!inner(event_id)")
      .eq("orders.event_id", eventId)
      .or(`first_name.ilike.%${longest}%,last_name.ilike.%${longest}%`)
      .limit(50);
    attendeeIds = (atts ?? [])
      .filter((a) => {
        const full = `${a.first_name ?? ""} ${a.last_name ?? ""}`.toLowerCase();
        return words.every((w) => full.includes(w));
      })
      .map((a) => a.id);
  }

  // Boletos de esas órdenes/asistentes + coincidencia por N.º de boleto o token.
  let query = db
    .from("tickets")
    .select("id, qr_token, ticket_number, status, ticket_types(name), attendees(first_name, last_name), orders(buyer_name, buyer_email)")
    .eq("event_id", eventId)
    .limit(30);
  const ors = [`qr_token.ilike.${safe}%`, `ticket_number.ilike.%${safe}%`];
  if (orderIds.length) ors.push(`order_id.in.(${orderIds.join(",")})`);
  if (attendeeIds.length) ors.push(`attendee_id.in.(${attendeeIds.join(",")})`);
  query = query.or(ors.join(","));

  const { data: tickets } = await query;
  const results = (tickets ?? []).map((t) => {
    const ord = t.orders as unknown as { buyer_name: string | null; buyer_email: string | null } | null;
    const tt = t.ticket_types as unknown as { name: string } | null;
    const at = t.attendees as unknown as { first_name: string | null; last_name: string | null } | null;
    return {
      qrToken: t.qr_token,
      name: attendeeDisplayName(at) || ord?.buyer_name || ord?.buyer_email || "Asistente",
      buyer: ord?.buyer_name ?? null,
      ticketNumber: (t as { ticket_number?: string | null }).ticket_number ?? null,
      type: tt?.name ?? "Boleto",
      status: t.status,
    };
  });
  return NextResponse.json({ results });
}
