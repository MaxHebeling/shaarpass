import { pdfFilename, renderTicketsPdf } from "@/lib/tickets/pdf";
import type { OrderTicket, OrderTicketsBundle } from "@/lib/tickets/orderTickets";

/** Respuesta HTTP con el PDF de boletos (privada, sin caché compartida ni indexado). */
export async function ticketsPdfResponse(b: OrderTicketsBundle, tickets: OrderTicket[], prefix: string): Promise<Response> {
  const bytes = await renderTicketsPdf(b, tickets);
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="${pdfFilename(prefix, b.event.title)}"`,
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex",
    },
  });
}
