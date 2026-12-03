import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { rateLimit, clientIp, retryAfterHeaders } from "@/lib/rateLimit";
import { loadOrderTickets } from "@/lib/tickets/orderTickets";
import { ticketsPdfResponse } from "@/lib/tickets/pdfResponse";

export const runtime = "nodejs";

/**
 * PDF con TODOS los boletos de una compra (una página por asistente). El
 * manage_token de la orden es la credencial (enlace del correo de confirmación).
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (token.length < 32 || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return NextResponse.json({ error: "enlace inválido" }, { status: 400 });
  }
  const db = createAdminClient();
  const rl = await rateLimit({ key: `order:pdf:${clientIp(req)}`, max: 20, windowSeconds: 60, db });
  if (!rl.ok) return NextResponse.json({ error: "Demasiadas solicitudes" }, { status: 429, headers: retryAfterHeaders(rl) });

  const b = await loadOrderTickets(db, { manageToken: token });
  if (!b || b.order.status !== "paid" || !b.tickets.length) {
    return NextResponse.json({ error: "compra no disponible" }, { status: 404 });
  }
  return ticketsPdfResponse(b, b.tickets, "boletos");
}
