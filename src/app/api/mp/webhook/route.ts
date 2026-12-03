import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendOrderTicketsEmail } from "@/lib/email/orderTickets";
import { getSellerToken, getPayment } from "@/lib/mp/client";
import { verifyMpSignature } from "@/lib/mp/webhook";

export const runtime = "nodejs";

/** Webhook de Mercado Pago. La notificación trae el id del pago; consultamos el
 *  pago REAL en MP (con el token del vendedor) — así un webhook falso no puede
 *  fingir una aprobación. Al aprobarse, emite los boletos (confirm_order_paid). */
async function handle(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const orgId = url.searchParams.get("org");

  // id del pago: formato nuevo (type=payment, data.id) o IPN viejo (topic=payment, id).
  let type = url.searchParams.get("type") || url.searchParams.get("topic") || "";
  let paymentId = url.searchParams.get("data.id") || url.searchParams.get("id") || "";
  if (!paymentId || !type) {
    try {
      const body = await req.json();
      type = type || body?.type || body?.action?.split(".")?.[0] || "";
      paymentId = paymentId || body?.data?.id || "";
    } catch { /* sin body */ }
  }

  // Solo nos interesan pagos. Otros temas (merchant_order, etc.) → 200 y salir.
  if (!type.includes("payment") || !paymentId || !orgId) return NextResponse.json({ received: true });

  // Verifica la firma HMAC si hay secreto configurado (defensa en profundidad; de
  // base ya re-consultamos el pago real en MP). Firma presente pero inválida → 401.
  const verdict = verifyMpSignature({
    signatureHeader: req.headers.get("x-signature"),
    requestId: req.headers.get("x-request-id"),
    dataId: url.searchParams.get("data.id") || url.searchParams.get("id"),
  });
  if (verdict === "invalid") return NextResponse.json({ error: "firma inválida" }, { status: 401 });

  const sellerToken = await getSellerToken(orgId);
  if (!sellerToken) return NextResponse.json({ received: true }); // org sin MP → nada que hacer

  const payment = await getPayment(sellerToken, paymentId);
  if (!payment) return NextResponse.json({ error: "pago no encontrado" }, { status: 500 }); // MP reintenta
  const orderId = payment.external_reference;
  if (!orderId) return NextResponse.json({ received: true });

  const db = createAdminClient();

  if (payment.status === "approved") {
    // Idempotente: webhook duplicado = no-op.
    const { error } = await db.rpc("confirm_order_paid", { p_order_id: orderId, p_payment_intent_id: `mp_${paymentId}` });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 }); // reintenta

    const sent = await sendOrderTicketsEmail(db, orderId);
    if (sent?.order.eventId) {
      try {
        const { sendWelcome } = await import("@/lib/email/campaignSend");
        await sendWelcome(db, sent.order.eventId, { email: sent.order.buyerEmail, name: sent.order.buyerName, country: sent.order.buyerCountry });
      } catch { /* best-effort */ }
    }
  } else if (payment.status === "rejected" || payment.status === "cancelled") {
    // Libera el inventario reservado (idempotente; sin efecto si ya está pagada).
    await db.rpc("release_order_holds", { p_order_id: orderId });
  }
  // 'pending'/'in_process' (OXXO/SPEI aún sin pagar) → esperamos otra notificación.

  return NextResponse.json({ received: true });
}

export async function POST(req: Request) { return handle(req); }
export async function GET(req: Request) { return handle(req); }
