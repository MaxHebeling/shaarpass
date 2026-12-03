/**
 * Una compra con todos sus boletos individuales (asistente, número, QR, estado).
 * Fuente única para el correo de confirmación, la página de la compra
 * (/orden/[token]) y los PDF. Usa el cliente admin: quien llama debe haber
 * autorizado antes (bearer token de la compra/boleto, o membresía del org).
 */
import { attendeeDisplayName } from "@/lib/ticketing/attendees";

// Cliente mínimo (admin de Supabase o su doble en pruebas).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (t: string) => any };

export interface OrderTicket {
  id: string;
  qrToken: string;
  ticketNumber: string | null;
  typeName: string;
  status: string;
  attendeeName: string;
  checkedInAt: string | null;
}

export interface OrderTicketsBundle {
  order: {
    id: string; status: string; buyerEmail: string; buyerName: string | null; manageToken: string | null;
    totalCents: number; currency: string; paidAt: string | null; eventId: string | null; buyerCountry: string | null;
  };
  event: {
    title: string; slug: string | null; coverImage: string | null; startsAt: string | null; endsAt: string | null;
    timezone: string; safetix: boolean; venueName: string | null; venueAddress: string | null; city: string | null;
  };
  brand: { name: string | null; logoUrl: string | null; whiteLabel: boolean };
  tickets: OrderTicket[];
}

const ORDER_COLS =
  "id, status, buyer_email, buyer_name, buyer_country, manage_token, total_cents, currency, paid_at, event_id, " +
  "events(title, slug, cover_image, starts_at, ends_at, timezone, safetix_enabled, city, venues(name, address)), " +
  "organizations(name, logo_url, white_label)";

const TICKET_COLS = "id, qr_token, ticket_number, status, checked_in_at, created_at, ticket_types(name), attendees(first_name, last_name, position)";

type One<T> = T | T[] | null | undefined;
const one = <T,>(v: One<T>): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);

/** Boletos que el comprador puede usar/descargar (excluye anulados y reembolsados). */
export const USABLE_TICKET_STATUSES = ["valid", "checked_in"] as const;

export async function loadOrderTickets(
  db: Db,
  by: { orderId: string } | { manageToken: string },
  opts: { includeUnusable?: boolean; includeTransferred?: boolean } = {},
): Promise<OrderTicketsBundle | null> {
  const q = db.from("orders").select(ORDER_COLS);
  const { data: o } = await ("orderId" in by ? q.eq("id", by.orderId) : q.eq("manage_token", by.manageToken)).maybeSingle();
  if (!o) return null;

  let tq = db.from("tickets").select(TICKET_COLS).eq("order_id", o.id);
  if (!opts.includeUnusable) tq = tq.in("status", [...USABLE_TICKET_STATUSES]);
  const { data: rawRows } = await tq.order("created_at");
  let rows = (rawRows ?? []) as { id: string }[];

  // Un boleto transferido o revendido ya pertenece a otra persona: deja de
  // mostrarse (y de poder descargarse) desde la compra original.
  if (!opts.includeTransferred && rows.length) {
    const { data: moved } = await db.from("ticket_transfers").select("ticket_id").in("ticket_id", rows.map((r) => r.id));
    const gone = new Set(((moved ?? []) as { ticket_id: string }[]).map((m) => m.ticket_id));
    if (gone.size) rows = rows.filter((r) => !gone.has(r.id));
  }

  type Row = {
    id: string; qr_token: string; ticket_number?: string | null; status: string; checked_in_at: string | null;
    ticket_types: One<{ name: string }>; attendees: One<{ first_name: string | null; last_name: string | null; position: number | null }>;
  };
  const tickets = (rows as Row[])
    .map((t) => ({ t, att: one(t.attendees) }))
    // Orden estable: Boleto 1, 2, 3… según el lugar registrado en el checkout.
    .sort((a, b) => (a.att?.position ?? 1e9) - (b.att?.position ?? 1e9))
    .map(({ t, att }) => ({
      id: t.id,
      qrToken: t.qr_token,
      ticketNumber: t.ticket_number ?? null,
      typeName: one(t.ticket_types)?.name ?? "Boleto",
      status: t.status,
      attendeeName: attendeeDisplayName(att, o.buyer_name ?? ""),
      checkedInAt: t.checked_in_at,
    }));

  const ev = one(o.events as One<{
    title: string; slug: string | null; cover_image: string | null; starts_at: string | null; ends_at: string | null;
    timezone: string | null; safetix_enabled: boolean | null; city: string | null; venues: One<{ name: string | null; address: string | null }>;
  }>);
  const venue = one(ev?.venues);
  const org = one(o.organizations as One<{ name: string | null; logo_url: string | null; white_label: boolean | null }>);

  return {
    order: {
      id: o.id, status: o.status, buyerEmail: o.buyer_email, buyerName: o.buyer_name ?? null, manageToken: o.manage_token ?? null,
      totalCents: o.total_cents, currency: o.currency, paidAt: o.paid_at ?? null, eventId: o.event_id ?? null, buyerCountry: o.buyer_country ?? null,
    },
    event: {
      title: ev?.title ?? "Tu evento", slug: ev?.slug ?? null, coverImage: ev?.cover_image ?? null,
      startsAt: ev?.starts_at ?? null, endsAt: ev?.ends_at ?? null, timezone: ev?.timezone || "America/Mexico_City",
      safetix: !!ev?.safetix_enabled, venueName: venue?.name ?? null, venueAddress: venue?.address ?? null, city: ev?.city ?? null,
    },
    brand: { name: org?.name ?? null, logoUrl: org?.logo_url ?? null, whiteLabel: !!org?.white_label },
    tickets,
  };
}

/** "jueves 11 de diciembre de 2026, 7:00 p.m." en la zona del evento. */
export function formatEventWhen(iso: string | null, tz: string): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("es-MX", {
      weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: tz,
    });
  } catch { return ""; }
}

export function appBaseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL ?? "https://www.shaarpass.io";
}

export const ticketPdfUrl = (qrToken: string) => `${appBaseUrl()}/api/ticket/pdf?token=${encodeURIComponent(qrToken)}`;
export const orderPdfUrl = (manageToken: string) => `${appBaseUrl()}/api/orden/${encodeURIComponent(manageToken)}/pdf`;
export const orderPageUrl = (manageToken: string) => `${appBaseUrl()}/orden/${encodeURIComponent(manageToken)}`;
export const ticketPageUrl = (qrToken: string) => `${appBaseUrl()}/t/${encodeURIComponent(qrToken)}`;

/** Texto para compartir un boleto por WhatsApp (sin datos de pago). */
export function whatsappShareUrl(t: { attendeeName: string; qrToken: string; ticketNumber: string | null }, eventTitle: string): string {
  const who = t.attendeeName ? `${t.attendeeName}, ` : "";
  const num = t.ticketNumber ? ` (${t.ticketNumber})` : "";
  const text = `🎟️ ${who}este es tu boleto${num} para ${eventTitle}: ${ticketPageUrl(t.qrToken)}`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}
