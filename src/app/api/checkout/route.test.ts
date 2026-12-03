/**
 * Cobertura E2E del checkout de Stripe (sin red).
 *
 * Ejercita la ruta HTTP completa —validación, rate limit, idempotencia, precios
 * autoritativos desde la BD, límites por comprador y creación del PaymentIntent—
 * con Supabase y Stripe mockeados. Lo que se protege aquí es el dinero: que el
 * `amount` cobrado y el `application_fee_amount` salgan siempre de computeFees y
 * nunca del cliente.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createFakeDb, type QueryContext, type FakeDb } from "@/test/fakeSupabase";
import { computeFees } from "@/lib/ticketing/fees";

const h = vi.hoisted(() => ({
  db: null as unknown as FakeDb,
  paymentIntentsCreate: null as unknown as ReturnType<typeof vi.fn>,
  customersCreate: null as unknown as ReturnType<typeof vi.fn>,
  mpSellerToken: "APP_USR-seller" as string | null,
  mpCreatePref: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => h.db }));
vi.mock("@/lib/stripe/client", () => ({
  getStripe: () => ({ paymentIntents: { create: h.paymentIntentsCreate }, customers: { create: h.customersCreate } }),
}));
vi.mock("@/lib/mp/client", () => ({
  getSellerToken: async () => h.mpSellerToken,
  createPreference: (...a: unknown[]) => (h.mpCreatePref as unknown as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("@/lib/email/tickets", () => ({ sendTicketEmail: vi.fn(async () => undefined) }));
vi.mock("@/lib/email/campaignSend", () => ({ sendWelcome: vi.fn(async () => undefined) }));
vi.mock("@/lib/email/campaigns", () => ({ sendBulkEmail: vi.fn(async () => undefined) }));

import { POST } from "./route";

// ─── fixtures ────────────────────────────────────────────────────────────────

const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const TYPE_ID = "22222222-2222-4222-8222-222222222222";
const ORG_ID = "33333333-3333-4333-8333-333333333333";
const ORDER_ID = "44444444-4444-4444-8444-444444444444";

const PRICE_CENTS = 25_000; // $250.00 MXN
const QTY = 2;

type Overrides = {
  event?: Record<string, unknown>;
  priceCents?: number;
  existingOrder?: { id: string; stripe_payment_intent_id: string | null } | null;
  rpc?: Record<string, { data?: unknown; error?: unknown }>;
  phases?: { id: string; ticket_type_id: string; kind: string; price_cents: number; starts_at: string | null; ends_at: string | null }[];
  attendeesInsertError?: boolean;
  itemsInsertError?: boolean;
};

/** Valor con el que se filtró una columna (p. ej. filterVal(ctx, "idempotency_key")). */
function filterVal(ctx: QueryContext, column: string): unknown {
  return ctx.filters.find((f) => f.args[0] === column)?.args[1];
}

function setup(o: Overrides = {}) {
  const event = {
    id: EVENT_ID,
    org_id: ORG_ID,
    currency: "mxn",
    status: "published",
    queue_enabled: false,
    onsale_at: null,
    queue_wave_size: 50,
    max_tickets_per_buyer: null,
    presale_enabled: false,
    presale_ends_at: null,
    organizations: { stripe_account_id: "acct_org_123", charges_enabled: true, payouts_enabled: true, absorb_fees: false, oxxo_enabled: true, spei_enabled: false, payment_gateway: "stripe", mp_connected: false },
    ...o.event,
  };
  const price = o.priceCents ?? PRICE_CENTS;

  h.db = createFakeDb({
    rpc: (fn) => {
      if (o.rpc?.[fn]) return o.rpc[fn];
      if (fn === "hit_rate_limit") return { data: true };
      return { data: null };
    },
    tables: (ctx) => {
      if (ctx.table === "orders" && ctx.op === "select") {
        // Chequeo de idempotencia.
        if (filterVal(ctx, "idempotency_key") !== undefined) return { data: o.existingOrder ?? null };
        // Relectura para el correo (flujo gratis).
        return {
          data: {
            buyer_email: "ana@test.mx",
            total_cents: 0,
            currency: "mxn",
            events: { title: "Concierto", slug: "concierto", cover_image: null, starts_at: "2026-09-01T02:00:00Z", timezone: "America/Mexico_City", safetix_enabled: false },
            organizations: { name: "Org", logo_url: null, white_label: false },
          },
        };
      }
      if (ctx.table === "orders" && ctx.op === "insert") return { data: { id: ORDER_ID, manage_token: "tok_compra" } };
      if (ctx.table === "attendees" && ctx.op === "insert" && o.attendeesInsertError) return { error: { message: "fallo" } };
      if (ctx.table === "order_items" && ctx.op === "insert" && o.itemsInsertError) return { error: { message: "column does not exist" } };
      if (ctx.table === "events") return { data: event };
      if (ctx.table === "ticket_types") {
        return { data: [{ id: TYPE_ID, price_cents: price, currency: "mxn", event_id: EVENT_ID }] };
      }
      if (ctx.table === "ticket_price_phases") return { data: o.phases ?? [] };
      if (ctx.table === "tickets") return { data: [{ qr_token: "qr_1", ticket_types: { name: "General" } }] };
      return undefined;
    },
  });

  h.paymentIntentsCreate = vi.fn(async () => ({ id: "pi_test_123", client_secret: "pi_test_123_secret" }));
  h.customersCreate = vi.fn(async () => ({ id: "cus_test_123" }));
  h.mpSellerToken = "APP_USR-seller";
  h.mpCreatePref = vi.fn(async () => ({ id: "pref_1", initPoint: "https://mp/checkout/pref_1" }));
}

/** Un asistente (nombre + apellido) por boleto de los items dados. */
function attendeesFor(items: { ticketTypeId: string; quantity: number }[]) {
  return items.flatMap((it) =>
    Array.from({ length: it.quantity }, (_, i) => ({ ticketTypeId: it.ticketTypeId, firstName: `Asistente${i + 1}`, lastName: "Prueba" })));
}

function body(extra: Record<string, unknown> = {}) {
  const base = {
    eventId: EVENT_ID,
    buyerEmail: "ana@test.mx",
    buyerFirstName: "Ana",
    buyerLastName: "López",
    buyerCity: "Guadalajara",
    buyerCountry: "México",
    sessionId: "sess_abcdefgh",
    idempotencyKey: "idem_abcdefgh",
    items: [{ ticketTypeId: TYPE_ID, quantity: QTY }],
    ...extra,
  };
  return "attendees" in extra ? base : { ...base, attendees: attendeesFor(base.items as { ticketTypeId: string; quantity: number }[]) };
}

function post(payload: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request("https://www.shaarpass.io/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "189.0.0.1", ...headers },
      body: JSON.stringify(payload),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  setup();
});

// ─── validación y defensa ────────────────────────────────────────────────────

describe("checkout — validación y defensa", () => {
  it("payload inválido → 400 y no toca Stripe", async () => {
    const res = await post({ eventId: "no-es-uuid" });
    expect(res.status).toBe(400);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("rate limit excedido → 429 con Retry-After y sin cobrar", async () => {
    setup({ rpc: { hit_rate_limit: { data: false } } });
    const res = await post(body());
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("evento no publicado → 404", async () => {
    setup({ event: { status: "draft" } });
    const res = await post(body());
    expect(res.status).toBe(404);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("organizador sin cuenta conectada → 409", async () => {
    setup({ event: { organizations: { stripe_account_id: null, charges_enabled: false, payouts_enabled: false } } });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("organizador conectado pero charges_enabled=false → 409", async () => {
    setup({ event: { organizations: { stripe_account_id: "acct_org_123", charges_enabled: false, payouts_enabled: false } } });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("cargo directo: vende con charges_enabled aunque payouts_enabled sea false", async () => {
    // Clave del modelo direct charge: el dinero cae en la cuenta del organizador en
    // cuanto puede cobrar; los payouts en verificación NO deben bloquear la venta.
    setup({ event: { organizations: { stripe_account_id: "acct_org_123", charges_enabled: true, payouts_enabled: false } } });
    const res = await post(body());
    expect(res.status).toBe(200);
    expect(h.paymentIntentsCreate).toHaveBeenCalled();
  });

  it("supera el límite de boletos por comprador → 409", async () => {
    setup({ event: { max_tickets_per_buyer: 1 } });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("cuenta compras previas contra el límite → 409", async () => {
    setup({ event: { max_tickets_per_buyer: 3 }, rpc: { hit_rate_limit: { data: true }, buyer_ticket_count: { data: 2 } } });
    const res = await post(body()); // 2 previos + 2 nuevos > 3
    expect(res.status).toBe(409);
  });
});

// ─── idempotencia ────────────────────────────────────────────────────────────

describe("checkout — idempotencia", () => {
  it("una key ya usada devuelve la orden existente sin cobrar de nuevo", async () => {
    setup({ existingOrder: { id: ORDER_ID, stripe_payment_intent_id: "pi_previo" } });
    const res = await post(body());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ orderId: ORDER_ID, reused: true });
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("pasa la idempotencyKey y la cuenta Connect a Stripe (dedup + cargo directo)", async () => {
    await post(body());
    expect(h.paymentIntentsCreate).toHaveBeenCalledWith(expect.anything(), {
      idempotencyKey: "idem_abcdefgh",
      stripeAccount: "acct_org_123",
    });
  });
});

// ─── el dinero ───────────────────────────────────────────────────────────────

describe("checkout — el cobro cuadra", () => {
  it("crea un CARGO DIRECTO con el total y la comisión de computeFees", async () => {
    const res = await post(body());
    expect(res.status).toBe(200);
    // El cargo directo devuelve la cuenta Connect para inicializar Stripe.js allí.
    await expect(res.json()).resolves.toMatchObject({ connectedAccountId: "acct_org_123" });

    const expected = computeFees(PRICE_CENTS * QTY, QTY, "mxn", 0);
    const [params, opts] = h.paymentIntentsCreate.mock.calls[0];
    expect(params).toMatchObject({
      amount: expected.totalCents,
      currency: "mxn",
      application_fee_amount: expected.applicationFeeCents, // margen (cargo directo)
      payment_method_types: ["card", "oxxo"], // MXN dentro del rango de OXXO
      receipt_email: "ana@test.mx",
      metadata: { order_id: ORDER_ID, event_id: EVENT_ID },
    });
    // Cargo DIRECTO (no destination): sin transfer_data y con stripeAccount.
    expect(params.transfer_data).toBeUndefined();
    expect(opts).toMatchObject({ stripeAccount: "acct_org_123" });
  });

  it("cargo directo: application_fee = MARGEN (no el fee con gross-up)", async () => {
    // Stripe le cobra su comisión a la cuenta del organizador; la plataforma solo su margen.
    await post(body());
    const expected = computeFees(PRICE_CENTS * QTY, QTY, "mxn", 0);
    const [params] = h.paymentIntentsCreate.mock.calls[0];
    expect(params.amount).toBe(expected.totalCents);                 // comprador paga con gross-up
    expect(params.application_fee_amount).toBe(expected.marginCents); // plataforma cobra su margen
  });

  it("modo absorbido: el comprador paga el precio de lista y application_fee = margen", async () => {
    setup({ event: { organizations: { stripe_account_id: "acct_org_123", charges_enabled: true, payouts_enabled: true, absorb_fees: true } } });
    await post(body());
    const expected = computeFees(PRICE_CENTS * QTY, QTY, "mxn", 0, true);
    const [params] = h.paymentIntentsCreate.mock.calls[0];
    expect(params.amount).toBe(PRICE_CENTS * QTY);                    // precio de lista exacto, sin fee
    expect(params.amount).toBe(expected.totalCents);
    expect(params.application_fee_amount).toBe(expected.marginCents); // plataforma sigue cobrando margen
  });

  it("SPEI habilitado: ofrece customer_balance y crea un Customer en la cuenta conectada", async () => {
    setup({ event: { organizations: { stripe_account_id: "acct_org_123", charges_enabled: true, payouts_enabled: true, absorb_fees: false, oxxo_enabled: true, spei_enabled: true } } });
    await post(body());
    const [params] = h.paymentIntentsCreate.mock.calls[0];
    expect(params.payment_method_types).toEqual(["card", "oxxo", "customer_balance"]);
    expect(h.customersCreate).toHaveBeenCalledTimes(1);
    expect(h.customersCreate.mock.calls[0][1]).toMatchObject({ stripeAccount: "acct_org_123" });
    expect(params.customer).toBe("cus_test_123");
  });

  it("campo personalizado requerido faltante → 400 sin cobrar", async () => {
    setup({ event: { custom_fields: [{ key: "empresa", label: "Empresa", type: "text", required: true }] } });
    const res = await post(body()); // sin customData
    expect(res.status).toBe(400);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("campos personalizados válidos → se guardan en la orden (custom_data)", async () => {
    setup({ event: { custom_fields: [{ key: "empresa", label: "Empresa", type: "text", required: true }] } });
    const res = await post(body({ customData: { empresa: "ACME", basura: "x" } }));
    expect(res.status).toBe(200);
    const order = h.db.queries.find((q) => q.table === "orders" && q.op === "insert");
    expect(order?.payload).toMatchObject({ custom_data: { empresa: "ACME" } }); // ignora clave no definida
  });

  it("Mercado Pago: crea preferencia con marketplace_fee = margen y devuelve init_point", async () => {
    setup({ event: { organizations: { stripe_account_id: null, charges_enabled: false, payouts_enabled: false, absorb_fees: false, oxxo_enabled: false, spei_enabled: false, payment_gateway: "mercadopago", mp_connected: true } } });
    const res = await post(body());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ mpInitPoint: "https://mp/checkout/pref_1" });
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
    const expected = computeFees(PRICE_CENTS * QTY, QTY, "mxn", 0);
    const [arg] = h.mpCreatePref.mock.calls[0];
    expect(arg.marketplaceFee).toBeCloseTo(expected.marginCents / 100, 2);
    expect(arg.externalReference).toBe(ORDER_ID);
  });

  it("Mercado Pago elegido pero NO conectado → 409 sin cobrar", async () => {
    setup({ event: { organizations: { stripe_account_id: null, charges_enabled: false, payouts_enabled: false, absorb_fees: false, oxxo_enabled: false, spei_enabled: false, payment_gateway: "mercadopago", mp_connected: false } } });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.mpCreatePref).not.toHaveBeenCalled();
  });

  it("sin capabilities activas: NO ofrece OXXO ni SPEI (evita romper el PI)", async () => {
    setup({ event: { organizations: { stripe_account_id: "acct_org_123", charges_enabled: true, payouts_enabled: true, absorb_fees: false, oxxo_enabled: false, spei_enabled: false } } });
    await post(body());
    const [params] = h.paymentIntentsCreate.mock.calls[0];
    expect(params.payment_method_types).toEqual(["card"]);
    expect(h.customersCreate).not.toHaveBeenCalled();
  });

  it("el precio sale de la BD, no del cliente", async () => {
    // El cliente intenta colar un precio propio; el body ni siquiera lo acepta,
    // y el total debe seguir la tarifa de la BD (que aquí bajamos a $100).
    setup({ priceCents: 10_000 });
    await post(body({ priceCents: 1, unitPriceCents: 1 }));
    const [params] = h.paymentIntentsCreate.mock.calls[0];
    expect(params.amount).toBe(computeFees(10_000 * QTY, QTY, "mxn", 0).totalCents);
  });

  it("guarda el payment_intent en la orden y devuelve el clientSecret", async () => {
    const res = await post(body());
    const json = await res.json();
    expect(json.clientSecret).toBe("pi_test_123_secret");
    expect(json.orderId).toBe(ORDER_ID);

    const update = h.db.queries.find((q) => q.table === "orders" && q.op === "update");
    expect(update?.payload).toEqual({ stripe_payment_intent_id: "pi_test_123" });
  });

  it("reserva inventario antes de cobrar", async () => {
    await post(body());
    const holds = h.db.rpcCalls.filter((c) => c.fn === "create_hold");
    expect(holds).toHaveLength(1);
    expect(holds[0].args).toMatchObject({ p_ticket_type: TYPE_ID, p_quantity: QTY });
  });

  it("sin stock → 409 y no se cobra", async () => {
    setup({ rpc: { hit_rate_limit: { data: true }, create_hold: { error: { message: "sin stock" } } } });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });
});

// ─── evento gratuito ─────────────────────────────────────────────────────────

describe("checkout — evento gratuito", () => {
  it("no pasa por Stripe y confirma la orden de inmediato", async () => {
    setup({ priceCents: 0, event: { organizations: { stripe_account_id: null, payouts_enabled: false } } });
    const res = await post(body());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ free: true, orderId: ORDER_ID });
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(h.db.rpcCalls.some((c) => c.fn === "confirm_order_paid" && c.args.p_order_id === ORDER_ID)).toBe(true);
  });
});

// ─── cola virtual y presale ──────────────────────────────────────────────────

describe("checkout — control de acceso a la compra", () => {
  it("cola activa sin turno admitido → 403", async () => {
    setup({ event: { queue_enabled: true }, rpc: { hit_rate_limit: { data: true }, is_queue_admitted: { data: false } } });
    const res = await post(body({ queueToken: "token-invalido" }));
    expect(res.status).toBe(403);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("presale activa sin código válido → 403", async () => {
    setup({
      event: { presale_enabled: true, presale_ends_at: "2099-01-01T00:00:00Z" },
      rpc: { hit_rate_limit: { data: true }, validate_presale_code: { data: false } },
    });
    const res = await post(body({ presaleCode: "NOPE" }));
    expect(res.status).toBe(403);
  });

  it("presale activa con código válido → deja pasar y consume el código", async () => {
    setup({
      event: { presale_enabled: true, presale_ends_at: "2099-01-01T00:00:00Z" },
      rpc: { hit_rate_limit: { data: true }, validate_presale_code: { data: true } },
    });
    const res = await post(body({ presaleCode: "FAN2026" }));
    expect(res.status).toBe(200);
    expect(h.db.rpcCalls.some((c) => c.fn === "consume_presale_code")).toBe(true);
  });
});

// ─── fases de precio (preventa / venta) ──────────────────────────────────────

describe("checkout — fases de precio", () => {
  const nowISO = (offsetMin: number) => new Date(Date.now() + offsetMin * 60_000).toISOString();

  it("cobra el precio de la PREVENTA vigente, no el precio base", async () => {
    setup({
      phases: [
        { id: "pre", ticket_type_id: TYPE_ID, kind: "presale", price_cents: 20_000, starts_at: nowISO(-60), ends_at: nowISO(60) },
        { id: "sal", ticket_type_id: TYPE_ID, kind: "sale", price_cents: 25_000, starts_at: nowISO(60), ends_at: nowISO(240) },
      ],
    });
    const res = await post(body());
    expect(res.status).toBe(200);
    const ins = h.db.queries.find((q) => q.table === "orders" && q.op === "insert")?.payload as { subtotal_cents: number } | undefined;
    expect(ins?.subtotal_cents).toBe(20_000 * QTY); // preventa, no los $250 base
  });

  it("guarda la fase aplicada en order_items (auditoría)", async () => {
    setup({
      phases: [
        { id: "pre", ticket_type_id: TYPE_ID, kind: "presale", price_cents: 20_000, starts_at: nowISO(-60), ends_at: nowISO(60) },
        { id: "sal", ticket_type_id: TYPE_ID, kind: "sale", price_cents: 25_000, starts_at: nowISO(60), ends_at: nowISO(240) },
      ],
    });
    await post(body());
    const items = h.db.queries.find((q) => q.table === "order_items" && q.op === "insert")?.payload as Array<{ price_phase_id: string; phase_kind: string }> | undefined;
    expect(items?.[0].phase_kind).toBe("presale");
    expect(items?.[0].price_phase_id).toBe("pre");
  });

  it("tipo fuera de fase (próximamente) → 409 sin cobrar", async () => {
    setup({ phases: [{ id: "sal", ticket_type_id: TYPE_ID, kind: "sale", price_cents: 25_000, starts_at: nowISO(60), ends_at: nowISO(240) }] });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("venta cerrada → 409 sin cobrar", async () => {
    setup({ phases: [{ id: "sal", ticket_type_id: TYPE_ID, kind: "sale", price_cents: 25_000, starts_at: nowISO(-240), ends_at: nowISO(-60) }] });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });
});

describe("checkout — inscripción individual (un asistente por boleto)", () => {
  it("sin asistentes → 400 y no reserva inventario ni crea orden", async () => {
    setup();
    const res = await post(body({ attendees: undefined }));
    expect(res.status).toBe(400);
    expect(h.db.rpcCalls.filter((c) => c.fn === "create_hold")).toHaveLength(0);
    expect(h.db.queries.some((q) => q.table === "orders" && q.op === "insert")).toBe(false);
  });

  it("asistente sin apellido → 400 indicando el boleto, sin cobrar", async () => {
    setup();
    const res = await post(body({ attendees: [
      { ticketTypeId: TYPE_ID, firstName: "Juan", lastName: "Pérez" },
      { ticketTypeId: TYPE_ID, firstName: "María", lastName: " " },
    ] }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Boleto 2: falta el apellido del asistente");
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("menos asistentes que boletos → 400", async () => {
    setup();
    const res = await post(body({ attendees: [{ ticketTypeId: TYPE_ID, firstName: "Juan", lastName: "Pérez" }] }));
    expect(res.status).toBe(400);
  });

  it("guarda un asistente por boleto (posición 1..N) en la orden, separado del comprador", async () => {
    setup();
    const res = await post(body({ attendees: [
      { ticketTypeId: TYPE_ID, firstName: " Juan ", lastName: "Pérez" },
      { ticketTypeId: TYPE_ID, firstName: "María", lastName: "López" },
    ] }));
    expect(res.status).toBe(200);
    const ins = h.db.queries.find((q) => q.table === "attendees" && q.op === "insert")?.payload;
    expect(ins).toEqual([
      { order_id: ORDER_ID, ticket_type_id: TYPE_ID, position: 1, first_name: "Juan", last_name: "Pérez" },
      { order_id: ORDER_ID, ticket_type_id: TYPE_ID, position: 2, first_name: "María", last_name: "López" },
    ]);
    const order = h.db.queries.find((q) => q.table === "orders" && q.op === "insert")?.payload as { buyer_name: string; manage_token: string };
    expect(order.buyer_name).toBe("Ana López");
    expect(order.manage_token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("si no se pueden guardar los asistentes → 500, libera inventario y NO cobra", async () => {
    setup({ attendeesInsertError: true });
    const res = await post(body());
    expect(res.status).toBe(500);
    expect(h.db.rpcCalls).toContainEqual({ fn: "release_order_holds", args: { p_order_id: ORDER_ID } });
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("si no se pueden guardar los renglones (order_items) → 500, orden fallida, NO cobra ni emite", async () => {
    setup({ itemsInsertError: true });
    const res = await post(body());
    expect(res.status).toBe(500);
    expect(h.db.rpcCalls).toContainEqual({ fn: "release_order_holds", args: { p_order_id: ORDER_ID } });
    expect(h.db.rpcCalls.some((c) => c.fn === "confirm_order_paid")).toBe(false);
    expect(h.paymentIntentsCreate).not.toHaveBeenCalled();
    const upd = h.db.queries.find((q) => q.table === "orders" && q.op === "update");
    expect(upd?.payload).toMatchObject({ status: "failed" });
  });

  it("evento gratis + fallo en order_items → no confirma (no hay boletos fantasma)", async () => {
    setup({ priceCents: 0, itemsInsertError: true });
    const res = await post(body());
    expect(res.status).toBe(500);
    expect(h.db.rpcCalls.some((c) => c.fn === "confirm_order_paid")).toBe(false);
  });

  it("evento gratis devuelve el enlace de la compra para descargar los boletos", async () => {
    setup({ priceCents: 0 });
    const res = await post(body());
    expect(await res.json()).toMatchObject({ free: true, orderId: ORDER_ID, manageToken: "tok_compra" });
  });
});
