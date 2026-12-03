import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { rateLimit, clientIp, retryAfterHeaders } from "@/lib/rateLimit";
import { loadOrderTickets } from "@/lib/tickets/orderTickets";
import { ticketsPdfResponse } from "@/lib/tickets/pdfResponse";

export const runtime = "nodejs";

/**
 * PDF de UN boleto. El token del boleto (qr_token) es la credencial, igual que
 * en /t/[token]. Solo boletos válidos de órdenes pagadas. Re-descargar no crea
 * inscripciones ni QR nuevos.
 */
export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (token.length < 16 || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return NextResponse.json({ error: "token inválido" }, { status: 400 });
  }
  const db = createAdminClient();
  const rl = await rateLimit({ key: `tkt:pdf:${clientIp(req)}`, max: 30, windowSeconds: 60, db });
  if (!rl.ok) return NextResponse.json({ error: "Demasiadas solicitudes" }, { status: 429, headers: retryAfterHeaders(rl) });

  const { data: t } = await db.from("tickets").select("id, order_id").eq("qr_token", token).maybeSingle();
  if (!t) return NextResponse.json({ error: "boleto no encontrado" }, { status: 404 });

  // Quien tiene el token vigente es el titular actual (incluye boletos recibidos por transferencia).
  const b = await loadOrderTickets(db, { orderId: t.order_id }, { includeTransferred: true });
  const ticket = b?.tickets.find((x) => x.id === t.id);
  if (!b || b.order.status !== "paid" || !ticket) {
    return NextResponse.json({ error: "boleto no disponible" }, { status: 404 });
  }
  return ticketsPdfResponse(b, [ticket], "boleto");
}
