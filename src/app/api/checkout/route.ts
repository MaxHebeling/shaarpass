import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe/client";
import { computeFees } from "@/lib/ticketing/fees";
import { resolvePrice, type PricePhase } from "@/lib/ticketing/pricing";
import { paymentMethodsFor, paymentMethodOptions, requiresCustomer } from "@/lib/stripe/paymentMethods";
import { validatePromo } from "@/lib/ticketing/promo";
import { parseCustomFields, validateCustomData } from "@/lib/ticketing/customFields";
import { validateAttendees } from "@/lib/ticketing/attendees";
import { isEdgeQueue, edgeAdmitted } from "@/lib/queue/edge";
import { rateLimit, clientIp, retryAfterHeaders } from "@/lib/rateLimit";

export const runtime = "nodejs";

const Body = z.object({
  eventId: z.string().uuid(),
  buyerEmail: z.string().email(),
  buyerFirstName: z.string().trim().min(1).max(60),
  buyerLastName: z.string().trim().min(1).max(60),
  buyerCity: z.string().trim().min(1).max(80),
  buyerCountry: z.string().trim().min(1).max(60),
  buyerPhone: z.string().trim().max(30).optional(),
  sessionId: z.string().min(8),
  idempotencyKey: z.string().min(8),
  promoCode: z.string().max(40).optional(),
  items: z
    .array(z.object({
      ticketTypeId: z.string().uuid(),
      quantity: z.number().int().min(1).max(50),
      seatIds: z.array(z.string().uuid()).optional(),       // modelo viejo (tabla seats)
      eventSeatIds: z.array(z.string().uuid()).optional(),  // modelo nuevo (event_seats)
    }))
    .min(1),
  services: z.array(z.object({ serviceId: z.string().uuid(), quantity: z.number().int().min(1).max(50) })).optional(),
  queueToken: z.string().optional(),
  presaleCode: z.string().optional(),
  customData: z.record(z.string(), z.string().max(500)).optional(), // respuestas a campos personalizados
  // Un asistente (nombre + apellido) por boleto. Se valida en detalle con validateAttendees.
  attendees: z.array(z.object({
    ticketTypeId: z.string().uuid(),
    firstName: z.string().max(200),
    lastName: z.string().max(200),
  })).max(500).optional(),
});

export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "payload inválido" }, { status: 400 });
  }
  const { eventId, buyerEmail, buyerFirstName, buyerLastName, buyerCity, buyerCountry, buyerPhone, sessionId, idempotencyKey, promoCode, items, services, queueToken, presaleCode, customData, attendees } = parsed.data;

  // Inscripción individual: cada boleto debe tener su asistente (nombre + apellido).
  // Se valida ANTES de reservar inventario o crear la orden.
  const attendeeCheck = validateAttendees(items, attendees);
  if (!attendeeCheck.ok) return NextResponse.json({ error: attendeeCheck.error }, { status: 400 });
  const attendeeRows = attendeeCheck.clean;
  const buyerName = `${buyerFirstName} ${buyerLastName}`.trim();
  const db = createAdminClient();

  // Rate limit por IP (anti-abuso): máx 30 intentos de checkout / minuto.
  const rl = await rateLimit({ key: `checkout:${clientIp(req)}`, max: 30, windowSeconds: 60, db });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Demasiados intentos, espera un momento" },
      { status: 429, headers: retryAfterHeaders(rl) },
    );
  }

  // Idempotencia: si ya existe una orden con esta key, devuélvela tal cual.
  const { data: existing } = await db
    .from("orders")
    .select("id, stripe_payment_intent_id")
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (existing) {
    return NextResponse.json({ orderId: existing.id, reused: true });
  }

  // Trae evento + org (necesitamos la cuenta Connect para el destination charge).
  const { data: event } = await db
    .from("events")
    .select("id, org_id, slug, title, currency, status, queue_enabled, onsale_at, queue_wave_size, max_tickets_per_buyer, presale_enabled, presale_ends_at, custom_fields, organizations(stripe_account_id, charges_enabled, payouts_enabled, absorb_fees, oxxo_enabled, spei_enabled, payment_gateway, mp_connected)")
    .eq("id", eventId)
    .single();
  if (!event || event.status !== "published") {
    return NextResponse.json({ error: "evento no disponible" }, { status: 404 });
  }

  // Cola virtual: solo compradores admitidos pueden pagar.
  if (event.queue_enabled) {
    const admitted = isEdgeQueue()
      ? edgeAdmitted(eventId, queueToken ?? "", event.onsale_at ?? null, event.queue_wave_size ?? 50)
      : (await db.rpc("is_queue_admitted", { p_event: eventId, p_token: queueToken ?? "" })).data;
    if (!admitted) return NextResponse.json({ error: "Tu turno en la cola expiró o no es válido. Vuelve a la fila." }, { status: 403 });
  }

  // Presale (Verified Fan): durante la ventana, exige un código válido.
  const inPresale = event.presale_enabled && (!event.presale_ends_at || new Date(event.presale_ends_at) > new Date());
  if (inPresale) {
    const { data: ok } = await db.rpc("validate_presale_code", { p_event: eventId, p_code: presaleCode ?? "" });
    if (!ok) return NextResponse.json({ error: "Este evento está en presale: necesitas un código de acceso válido." }, { status: 403 });
  }
  const org = event.organizations as unknown as { stripe_account_id: string | null; charges_enabled: boolean; payouts_enabled: boolean; absorb_fees: boolean; oxxo_enabled: boolean; spei_enabled: boolean; payment_gateway: string; mp_connected: boolean };
  const isMP = org?.payment_gateway === "mercadopago";

  // Campos de registro personalizados del evento (compatible: sin campos = sin efecto).
  const customFields = parseCustomFields(event.custom_fields);
  const customCheck = validateCustomData(customFields, customData);
  if (!customCheck.ok) return NextResponse.json({ error: customCheck.error }, { status: 400 });
  const customClean = customCheck.clean;

  // Precios autoritativos desde la BD (nunca confíes en el cliente).
  const ids = items.map((i) => i.ticketTypeId);
  const { data: types } = await db
    .from("ticket_types")
    .select("id, price_cents, currency, event_id")
    .in("id", ids);
  if (!types || types.length !== ids.length || types.some((t) => t.event_id !== eventId)) {
    return NextResponse.json({ error: "tipos de boleto inválidos" }, { status: 400 });
  }

  // Precio VIGENTE por fase (preventa/venta): se resuelve SIEMPRE en el servidor
  // según la hora actual y las fases; nunca con el precio que manda el navegador.
  // Si un tipo está fuera de toda fase (próximamente / cerrado), no se puede comprar.
  const { data: phaseRows } = await db
    .from("ticket_price_phases")
    .select("id, ticket_type_id, kind, price_cents, starts_at, ends_at")
    .in("ticket_type_id", ids);
  const phasesByType = new Map<string, PricePhase[]>();
  for (const r of phaseRows ?? []) {
    const arr = phasesByType.get(r.ticket_type_id) ?? [];
    arr.push({ id: r.id, kind: r.kind as "presale" | "sale", priceCents: r.price_cents, startsAt: r.starts_at, endsAt: r.ends_at });
    phasesByType.set(r.ticket_type_id, arr);
  }
  const priceOf = new Map<string, number>();
  const phaseOf = new Map<string, { id: string | null; kind: string | null }>();
  const nowTs = new Date();
  for (const t of types) {
    const ph = phasesByType.get(t.id) ?? [];
    if (!ph.length) {
      // Sin fases (compat): venta abierta al precio base del tipo.
      priceOf.set(t.id, t.price_cents);
      phaseOf.set(t.id, { id: null, kind: null });
      continue;
    }
    const r = resolvePrice(ph, nowTs);
    if (!r.purchasable || r.priceCents == null) {
      return NextResponse.json(
        { error: r.status === "upcoming" ? "La venta de uno de los boletos aún no comienza." : "La venta de uno de los boletos ya cerró." },
        { status: 409 },
      );
    }
    priceOf.set(t.id, r.priceCents);
    phaseOf.set(t.id, { id: r.phaseId, kind: r.phaseKind });
  }

  // 1) Reserva inventario: asientos por evento (nuevo), asientos viejos, o cantidad (GA).
  for (const it of items) {
    if (it.eventSeatIds?.length) {
      const { error } = await db.rpc("hold_event_seats", { p_seat_ids: it.eventSeatIds, p_session: sessionId, p_ttl_minutes: 10 });
      if (error) return NextResponse.json({ error: "asiento no disponible", detail: error.message }, { status: 409 });
    } else if (it.seatIds?.length) {
      const { error } = await db.rpc("hold_seats", { p_seat_ids: it.seatIds, p_session: sessionId, p_ttl_minutes: 10 });
      if (error) return NextResponse.json({ error: "asiento no disponible", detail: error.message }, { status: 409 });
    } else {
      const { error } = await db.rpc("create_hold", {
        p_ticket_type: it.ticketTypeId,
        p_quantity: it.quantity,
        p_session_id: sessionId,
        p_ttl_minutes: 10,
      });
      if (error) return NextResponse.json({ error: "sin stock suficiente", detail: error.message }, { status: 409 });
    }
  }

  // 2) Subtotal bruto + descuento (promo) autoritativo + fee transparente.
  const grossCents = items.reduce((s, it) => s + (priceOf.get(it.ticketTypeId) ?? 0) * it.quantity, 0);
  const ticketCount = items.reduce((s, it) => s + it.quantity, 0);

  // Límite de boletos por comprador (anti-acaparamiento).
  if (event.max_tickets_per_buyer != null) {
    if (ticketCount > event.max_tickets_per_buyer) {
      return NextResponse.json({ error: `Máximo ${event.max_tickets_per_buyer} boletos por persona` }, { status: 409 });
    }
    const { data: prior } = await db.rpc("buyer_ticket_count", { p_event: eventId, p_email: buyerEmail });
    if ((prior ?? 0) + ticketCount > event.max_tickets_per_buyer) {
      return NextResponse.json({ error: `Ya alcanzaste el límite de ${event.max_tickets_per_buyer} boletos para este evento` }, { status: 409 });
    }
  }

  let discountCents = 0;
  let promoId: string | null = null;
  if (promoCode?.trim()) {
    const promo = await validatePromo(db, eventId, promoCode, grossCents);
    if (!promo.valid) {
      return NextResponse.json({ error: promo.message ?? "Código no válido" }, { status: 409 });
    }
    discountCents = promo.discountCents ?? 0;
    promoId = promo.promoId ?? null;
  }

  const subtotalCents = Math.max(0, grossCents - discountCents);

  // Servicios/extras (validación de disponibilidad + total). Sin comisión de plataforma.
  let servicesTotal = 0;
  let svcRows: { service_id: string; quantity: number; unit_price_cents: number }[] = [];
  if (services?.length) {
    const svcIds = services.map((s) => s.serviceId);
    const { data: svc } = await db
      .from("services")
      .select("id, price_cents, inventory, sold, max_per_order, active, event_id")
      .in("id", svcIds);
    const byId = new Map((svc ?? []).map((s) => [s.id, s]));
    for (const s of services) {
      const def = byId.get(s.serviceId);
      if (!def || def.event_id !== eventId || !def.active) {
        return NextResponse.json({ error: "servicio inválido" }, { status: 400 });
      }
      if (s.quantity > def.max_per_order) {
        return NextResponse.json({ error: `máximo ${def.max_per_order} por orden` }, { status: 409 });
      }
      if (def.inventory != null && def.sold + s.quantity > def.inventory) {
        return NextResponse.json({ error: "servicio agotado" }, { status: 409 });
      }
      servicesTotal += def.price_cents * s.quantity;
      svcRows.push({ service_id: s.serviceId, quantity: s.quantity, unit_price_cents: def.price_cents });
    }
  }
  // El procesamiento de Stripe aplica a TODO el cargo (boletos + extras): los
  // extras van como passthrough (al organizador, sin margen, pero con su parte
  // de procesamiento cubierta por el gross-up).
  const fees = computeFees(subtotalCents, ticketCount, event.currency, servicesTotal, org?.absorb_fees ?? false);
  const orderTotal = fees.totalCents;
  const isFree = orderTotal <= 0;

  // Los pagos solo se exigen si HAY que cobrar. Los eventos gratis no necesitan pasarela.
  // Mercado Pago: basta con la cuenta MP conectada. Stripe (cargo directo): basta
  // charges_enabled (el dinero cae en la cuenta del organizador).
  if (!isFree) {
    if (isMP) {
      if (!org?.mp_connected) return NextResponse.json({ error: "organizador sin Mercado Pago conectado" }, { status: 409 });
    } else if (!org?.stripe_account_id || !org.charges_enabled) {
      return NextResponse.json({ error: "organizador sin pagos habilitados" }, { status: 409 });
    }
  }

  // 3) Crea la orden (pending) + items.
  const { data: order, error: orderErr } = await db
    .from("orders")
    .insert({
      event_id: eventId,
      org_id: event.org_id,
      buyer_email: buyerEmail,
      buyer_name: buyerName,
      buyer_phone: buyerPhone?.trim() || null,
      buyer_city: buyerCity,
      buyer_country: buyerCountry,
      status: "pending",
      subtotal_cents: subtotalCents,
      discount_cents: discountCents,
      promo_code_id: promoId,
      platform_fee_cents: fees.applicationFeeCents, // lo que realmente cobra la plataforma
      total_cents: orderTotal,
      custom_data: customClean,
      currency: event.currency,
      idempotency_key: idempotencyKey,
      // Enlace seguro de la compra: ver y volver a descargar todos los boletos.
      manage_token: crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, ""),
    })
    .select("id, manage_token")
    .single();
  if (orderErr || !order) {
    return NextResponse.json({ error: "no se pudo crear la orden" }, { status: 500 });
  }
  const { error: itemsErr } = await db.from("order_items").insert(
    items.map((it) => ({
      order_id: order.id,
      ticket_type_id: it.ticketTypeId,
      quantity: it.quantity,
      unit_price_cents: priceOf.get(it.ticketTypeId) ?? 0,
      price_phase_id: phaseOf.get(it.ticketTypeId)?.id ?? null,
      phase_kind: phaseOf.get(it.ticketTypeId)?.kind ?? null,
    }))
  );
  await db.from("ticket_holds").update({ order_id: order.id }).eq("session_id", sessionId).is("order_id", null);
  if (itemsErr) {
    // Sin renglones, confirm_order_paid no emitiría boletos: nunca cobrar una orden así.
    await db.rpc("release_order_holds", { p_order_id: order.id });
    await db.from("orders").update({ status: "failed" }).eq("id", order.id).eq("status", "pending");
    return NextResponse.json({ error: "No se pudo registrar tu compra. Intenta de nuevo." }, { status: 500 });
  }

  // Asistentes de la orden (uno por boleto). Al confirmarse el pago, cada boleto
  // emitido se vincula a su asistente (trigger orders_link_attendees, migración 0015).
  const { error: attErr } = await db.from("attendees").insert(
    attendeeRows.map((a) => ({
      order_id: order.id,
      ticket_type_id: a.ticketTypeId,
      position: a.position,
      first_name: a.firstName,
      last_name: a.lastName,
    })),
  );
  if (attErr) {
    // Sin asistentes no se cobra: la orden queda fallida y se libera el inventario.
    await db.rpc("release_order_holds", { p_order_id: order.id });
    await db.from("orders").update({ status: "failed" }).eq("id", order.id).eq("status", "pending");
    return NextResponse.json({ error: "No se pudieron registrar los asistentes. Intenta de nuevo." }, { status: 500 });
  }

  // Vincula los asientos reservados a la orden (para confirmar/reembolsar).
  const allSeatIds = items.flatMap((it) => it.seatIds ?? []);
  if (allSeatIds.length) {
    await db.from("seats").update({ order_id: order.id }).in("id", allSeatIds);
  }
  const allEventSeatIds = items.flatMap((it) => it.eventSeatIds ?? []);
  if (allEventSeatIds.length) {
    await db.from("event_seats").update({ order_id: order.id }).in("id", allEventSeatIds);
  }
  if (svcRows.length) {
    await db.from("order_services").insert(svcRows.map((s) => ({ order_id: order.id, ...s })));
  }
  // Consume el turno en la cola (ya entró a comprar). El edge es por tiempo puro, no marca.
  if (event.queue_enabled && queueToken && !isEdgeQueue()) {
    await db.rpc("mark_queue_used", { p_token: queueToken });
  }
  // Consume el código de presale (un solo uso).
  if (inPresale && presaleCode) {
    await db.rpc("consume_presale_code", { p_event: eventId, p_code: presaleCode });
  }

  // 4a) Evento GRATIS: sin pago. Emite boletos de inmediato y manda el correo.
  if (isFree) {
    await db.rpc("confirm_order_paid", { p_order_id: order.id, p_payment_intent_id: null });
    try {
      const { sendOrderTicketsEmail } = await import("@/lib/email/orderTickets");
      await sendOrderTicketsEmail(db, order.id);
    } catch { /* best-effort */ }
    // Automatización de bienvenida (si está activa).
    try {
      const { sendWelcome } = await import("@/lib/email/campaignSend");
      await sendWelcome(db, eventId, { email: buyerEmail, name: buyerName, country: buyerCountry });
    } catch { /* best-effort */ }
    return NextResponse.json({ free: true, orderId: order.id, manageToken: order.manage_token });
  }

  // 4-MP) Mercado Pago (marketplace): crea una preferencia de Checkout Pro con
  //    split. El dinero cae DIRECTO en la cuenta MP del organizador; marketplace_fee
  //    = nuestra comisión. Los boletos se emiten vía webhook al aprobarse el pago.
  if (isMP) {
    const { getSellerToken, createPreference } = await import("@/lib/mp/client");
    const sellerToken = await getSellerToken(event.org_id);
    if (!sellerToken) {
      await db.from("orders").update({ status: "failed" }).eq("id", order.id);
      return NextResponse.json({ error: "El organizador aún no puede recibir pagos (Mercado Pago)" }, { status: 409 });
    }
    const base = process.env.NEXT_PUBLIC_APP_URL ?? "https://www.shaarpass.io";
    const pref = await createPreference({
      sellerToken,
      items: [{ title: `Boletos — ${(event as { title?: string }).title ?? "evento"}`, quantity: 1, unit_price: orderTotal / 100 }],
      marketplaceFee: fees.applicationFeeCents / 100,
      payerEmail: buyerEmail,
      externalReference: order.id,
      notificationUrl: `${base}/api/mp/webhook?org=${event.org_id}`,
      backUrl: `${base}/e/${(event as { slug?: string }).slug ?? ""}/gracias`,
      metadata: { order_id: order.id, event_id: eventId },
    });
    if ("error" in pref) {
      await db.from("orders").update({ status: "failed" }).eq("id", order.id);
      return NextResponse.json({ error: pref.error }, { status: 502 });
    }
    return NextResponse.json({ orderId: order.id, mpInitPoint: pref.initPoint });
  }

  // 4) PaymentIntent con CARGO DIRECTO sobre la cuenta Connect del organizador:
  //    el cargo (y el dinero) vive en SU cuenta, no en la plataforma. En cargo
  //    directo Stripe le descuenta SU comisión a la cuenta del organizador, y la
  //    plataforma cobra por separado application_fee_amount = SU MARGEN
  //    (applicationFeeCents). Así el dinero del organizador nunca pasa por el RFC
  //    de la plataforma (requisito fiscal en México).
  //    Para MXN habilitamos OXXO (efectivo, asíncrono): el pago NO entra al
  //    confirmar; se emite una ficha y se cobra vía webhook cuando el comprador
  //    paga en la tienda. La reserva de inventario se extiende en ese momento.
  const connectedAccountId = org.stripe_account_id!;
  // Solo ofrecemos un método si la cuenta conectada tiene su capability ACTIVA;
  // si no, Stripe rechazaría todo el PaymentIntent y rompería el checkout.
  const methods = paymentMethodsFor(event.currency, orderTotal, { oxxo: !!org.oxxo_enabled, spei: !!org.spei_enabled });
  const intentParams: Stripe.PaymentIntentCreateParams = {
    amount: orderTotal,
    currency: event.currency,
    application_fee_amount: fees.applicationFeeCents,
    payment_method_types: methods as Stripe.PaymentIntentCreateParams["payment_method_types"],
    payment_method_options: paymentMethodOptions(methods) as Stripe.PaymentIntentCreateParams["payment_method_options"],
    receipt_email: buyerEmail,
    metadata: { order_id: order.id, event_id: eventId },
  };
  // SPEI (customer_balance) exige un Customer en el PI; se crea en la cuenta conectada.
  if (requiresCustomer(methods)) {
    const customer = await getStripe().customers.create(
      { email: buyerEmail, name: buyerName },
      { stripeAccount: connectedAccountId, idempotencyKey: `cust_${idempotencyKey}` },
    );
    intentParams.customer = customer.id;
  }
  const intent = await getStripe().paymentIntents.create(
    intentParams,
    { idempotencyKey, stripeAccount: connectedAccountId } // dedup + cargo directo
  );

  await db.from("orders").update({ stripe_payment_intent_id: intent.id }).eq("id", order.id);

  return NextResponse.json({
    orderId: order.id,
    clientSecret: intent.client_secret,
    connectedAccountId, // el cliente inicializa Stripe.js sobre esta cuenta
    fees,
  });
}
