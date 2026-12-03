import { NextResponse } from "next/server";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { ticketAccess } from "@/lib/tickets/adminAccess";
import { loadOrderTickets } from "@/lib/tickets/orderTickets";
import { sendTicketEmail } from "@/lib/email/tickets";
import { rateLimit } from "@/lib/rateLimit";

export const runtime = "nodejs";

/**
 * Reenvía UN boleto al correo del comprador responsable (owner/admin/staff).
 * No genera inscripciones ni QR nuevos: reenvía el mismo boleto. Queda en bitácora.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ ticketId: string }> }) {
  const { ticketId } = await params;
  if (!z.string().uuid().safeParse(ticketId).success) return NextResponse.json({ error: "Boleto inválido" }, { status: 400 });

  const access = await ticketAccess(ticketId);
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });
  if (!access.canEdit) return NextResponse.json({ error: "Tu rol no permite reenviar boletos" }, { status: 403 });

  const db = createAdminClient();
  const rl = await rateLimit({ key: `resend:${access.userId}`, max: 30, windowSeconds: 60, db });
  if (!rl.ok) return NextResponse.json({ error: "Demasiados reenvíos, espera un momento" }, { status: 429 });

  const b = await loadOrderTickets(db, { orderId: access.orderId! });
  const t = b?.tickets.find((x) => x.id === ticketId);
  if (!b || b.order.status !== "paid" || !t) return NextResponse.json({ error: "El boleto no está activo" }, { status: 409 });
  if (b.order.buyerEmail.endsWith("@shaarpass.io")) {
    return NextResponse.json({ error: "Esta inscripción (venta en puerta) no tiene correo registrado" }, { status: 409 });
  }

  const r = await sendTicketEmail({
    to: b.order.buyerEmail,
    eventTitle: b.event.title,
    eventDate: b.event.startsAt
      ? new Date(b.event.startsAt).toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric", timeZone: b.event.timezone })
      : "",
    coverImage: b.event.coverImage, eventSlug: b.event.slug,
    currency: b.order.currency, totalCents: b.order.totalCents, safetix: b.event.safetix,
    logoUrl: b.brand.logoUrl, brand: b.brand.name, whiteLabel: b.brand.whiteLabel,
    tickets: [{ qr_token: t.qrToken, typeName: t.typeName, attendeeName: t.attendeeName, ticketNumber: t.ticketNumber }],
  });
  if (!r.sent) return NextResponse.json({ error: "No se pudo enviar el correo" }, { status: 502 });

  await db.from("ticket_audit_log").insert({
    ticket_id: ticketId, event_id: access.eventId, org_id: access.orgId, actor_id: access.userId,
    action: "resend_ticket", after: { to: b.order.buyerEmail },
  });
  return NextResponse.json({ ok: true, to: b.order.buyerEmail });
}
