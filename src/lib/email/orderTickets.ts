/**
 * Correo de confirmación con TODOS los boletos individuales de una compra
 * (uno por asistente: nombre, número de boleto, QR, PDF y WhatsApp).
 * Único punto de envío para Stripe, Mercado Pago y eventos gratis.
 */
import { sendTicketEmail } from "@/lib/email/tickets";
import { attendeesLinkForOrder } from "@/lib/protocol/data";
import { loadOrderTickets, orderPageUrl, orderPdfUrl, type OrderTicketsBundle } from "@/lib/tickets/orderTickets";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** Envía los boletos de la orden al comprador. Devuelve la compra cargada (o null si no hay boletos). */
export async function sendOrderTicketsEmail(db: Db, orderId: string): Promise<OrderTicketsBundle | null> {
  const b = await loadOrderTickets(db, { orderId });
  if (!b || !b.tickets.length) return null;
  const { order, event, brand } = b;
  await sendTicketEmail({
    to: order.buyerEmail,
    eventTitle: event.title,
    eventDate: event.startsAt
      ? new Date(event.startsAt).toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric", timeZone: event.timezone })
      : "",
    coverImage: event.coverImage,
    eventSlug: event.slug,
    currency: order.currency,
    totalCents: order.totalCents,
    safetix: event.safetix,
    logoUrl: brand.logoUrl,
    brand: brand.name,
    whiteLabel: brand.whiteLabel,
    tickets: b.tickets.map((t) => ({ qr_token: t.qrToken, typeName: t.typeName, attendeeName: t.attendeeName, ticketNumber: t.ticketNumber })),
    attendeesUrl: await attendeesLinkForOrder(db, orderId),
    orderUrl: order.manageToken ? orderPageUrl(order.manageToken) : null,
    allPdfUrl: order.manageToken ? orderPdfUrl(order.manageToken) : null,
  });
  return b;
}
