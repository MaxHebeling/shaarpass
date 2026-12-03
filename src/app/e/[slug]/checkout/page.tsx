"use client";

import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { Elements, PaymentElement, useStripe, useElements } from "@stripe/react-stripe-js";
import { ArrowLeft, Loader2, ShieldCheck, Lock, Users, UserCheck } from "lucide-react";
import { getStripePromise } from "@/lib/stripe/browser";
import { createClient } from "@/lib/supabase/browser";
import { money } from "@/lib/money";
import { ourFeeCents } from "@/lib/ticketing/feeMath";
import { parseCustomFields, type CustomField } from "@/lib/ticketing/customFields";
import { attendeeSlots, nameFieldError, MAX_NAME_LENGTH } from "@/lib/ticketing/attendees";

interface CartItem { ticketTypeId: string; name: string; price_cents: number; quantity: number; seatIds?: string[]; eventSeatIds?: string[]; seatLabels?: string[]; }
interface Cart { eventId: string; eventSlug: string; currency: string; items: CartItem[]; }
interface Service { id: string; name: string; kind: string; price_cents: number; max_per_order: number; }

const KIND_EMOJI: Record<string, string> = { food: "🍔", drink: "🥤", parking: "🅿️", merch: "👕", vip: "⭐", access: "🎟️", extra: "✨" };

export default function CheckoutPage() {
  const { slug } = useParams<{ slug: string }>();
  const router = useRouter();
  const [cart, setCart] = useState<Cart | null>(null);
  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [city, setCity] = useState("");
  const [country, setCountry] = useState("");
  const [phone, setPhone] = useState("");
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [connectedAccountId, setConnectedAccountId] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Promo
  const [promoInput, setPromoInput] = useState("");
  const [promo, setPromo] = useState<{ code: string; discount: number } | null>(null);
  const [promoMsg, setPromoMsg] = useState<string | null>(null);
  const [promoLoading, setPromoLoading] = useState(false);
  // Servicios/extras
  const [services, setServices] = useState<Service[]>([]);
  const [svcQty, setSvcQty] = useState<Record<string, number>>({});
  const [presaleCode, setPresaleCode] = useState("");
  // Modelo de comisión del organizador: si absorbe, el comprador paga el precio de lista.
  const [absorbFees, setAbsorbFees] = useState(false);
  // Campos de registro personalizados del evento.
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [customData, setCustomData] = useState<Record<string, string>>({});
  // Registro de asistentes: un nombre + apellido por boleto (independiente del comprador).
  const [people, setPeople] = useState<{ firstName: string; lastName: string }[]>([]);
  const [showErrors, setShowErrors] = useState(false);

  useEffect(() => {
    const raw = sessionStorage.getItem(`cart:${slug}`);
    if (raw) setCart(JSON.parse(raw));
  }, [slug]);

  useEffect(() => {
    if (!cart) return;
    const db = createClient();
    db.from("services").select("id, name, kind, price_cents, max_per_order")
      .eq("event_id", cart.eventId).eq("active", true)
      .then(({ data }) => setServices(data ?? []));
    // Modelo de comisión del organizador + campos de registro personalizados.
    db.from("events").select("custom_fields, organizations(absorb_fees)").eq("id", cart.eventId).maybeSingle()
      .then(({ data }) => {
        const row = data as { custom_fields?: unknown; organizations: { absorb_fees: boolean } | null } | null;
        setAbsorbFees(!!row?.organizations?.absorb_fees);
        setCustomFields(parseCustomFields(row?.custom_fields));
      });
  }, [cart]);

  const slots = useMemo(() => (cart ? attendeeSlots(cart.items) : []), [cart]);
  // Mantiene un lugar por boleto si cambia la cantidad (conserva lo ya escrito).
  useEffect(() => {
    setPeople((prev) => slots.map((_, i) => prev[i] ?? { firstName: "", lastName: "" }));
  }, [slots]);
  const missingPeople = slots.filter((_, i) => nameFieldError(people[i]?.firstName ?? "") || nameFieldError(people[i]?.lastName ?? "")).length;
  function setPerson(i: number, field: "firstName" | "lastName", value: string) {
    setPeople((prev) => prev.map((p, j) => (j === i ? { ...p, [field]: value } : p)));
  }

  const totals = useMemo(() => {
    if (!cart) return { count: 0, gross: 0, discount: 0, subtotal: 0, fee: 0, servicesTotal: 0, total: 0 };
    const count = cart.items.reduce((s, i) => s + i.quantity, 0);
    const gross = cart.items.reduce((s, i) => s + i.price_cents * i.quantity, 0);
    const discount = Math.min(promo?.discount ?? 0, gross);
    const subtotal = Math.max(0, gross - discount);
    const servicesTotal = services.reduce((s, sv) => s + sv.price_cents * (svcQty[sv.id] ?? 0), 0);
    // Modo absorbido: el comprador paga el precio de lista (sin fee añadido).
    // Modo passed: la comisión incluye el procesamiento de Stripe sobre TODO el cargo.
    const fee = absorbFees ? 0 : ourFeeCents(subtotal, count, cart.currency, servicesTotal);
    return { count, gross, discount, subtotal, fee, servicesTotal, total: subtotal + servicesTotal + fee };
  }, [cart, promo, services, svcQty, absorbFees]);

  async function applyPromo() {
    if (!cart || !promoInput.trim()) return;
    setPromoLoading(true);
    setPromoMsg(null);
    try {
      const res = await fetch("/api/promo/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: cart.eventId, code: promoInput.trim(), subtotalCents: totals.gross }),
      });
      const data = await res.json();
      if (data.valid) {
        setPromo({ code: promoInput.trim().toUpperCase(), discount: data.discountCents });
        setPromoMsg("¡Código aplicado!");
      } else {
        setPromo(null);
        setPromoMsg(data.message ?? "Código no válido");
      }
    } catch {
      setPromoMsg("No se pudo validar el código");
    } finally {
      setPromoLoading(false);
    }
  }

  async function startPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!cart) return;
    if (missingPeople > 0) { setShowErrors(true); setError("Completa el nombre y apellido de cada asistente para continuar."); return; }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: cart.eventId,
          buyerEmail: email,
          buyerFirstName: firstName,
          buyerLastName: lastName,
          buyerCity: city,
          buyerCountry: country,
          buyerPhone: phone || undefined,
          sessionId: crypto.randomUUID(),
          idempotencyKey: crypto.randomUUID(),
          promoCode: promo?.code,
          items: cart.items.map((i) => ({ ticketTypeId: i.ticketTypeId, quantity: i.quantity, seatIds: i.seatIds, eventSeatIds: i.eventSeatIds })),
          services: services.filter((s) => (svcQty[s.id] ?? 0) > 0).map((s) => ({ serviceId: s.id, quantity: svcQty[s.id] })),
          queueToken: sessionStorage.getItem(`queue:${cart.eventId}`) ?? undefined,
          presaleCode: presaleCode || undefined,
          customData: customFields.length ? customData : undefined,
          attendees: slots.map((slot, i) => ({ ticketTypeId: slot.ticketTypeId, firstName: people[i]?.firstName ?? "", lastName: people[i]?.lastName ?? "" })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || data.error || "No se pudo iniciar el pago");
      // Evento gratis: ya se emitieron los boletos, sin pago → directo a gracias.
      if (data.free) {
        sessionStorage.removeItem(`cart:${slug}`);
        router.push(data.manageToken ? `/orden/${data.manageToken}?nuevo=1` : `/e/${slug}/gracias`);
        return;
      }
      // Mercado Pago: redirige al checkout hospedado por MP (tarjeta/OXXO/SPEI/MSI).
      if (data.mpInitPoint) { sessionStorage.removeItem(`cart:${slug}`); window.location.href = data.mpInitPoint; return; }
      if (!data.clientSecret) throw new Error("Falta configurar Stripe (claves de pago).");
      // Cargo directo: Stripe.js debe inicializarse sobre la cuenta del organizador.
      setConnectedAccountId(data.connectedAccountId);
      setClientSecret(data.clientSecret);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  if (!cart || cart.items.length === 0) {
    return (
      <main className="grid min-h-screen place-items-center px-6 text-center">
        <div>
          <p className="text-muted">Tu carrito está vacío.</p>
          <Link href={`/e/${slug}`} className="brand-text mt-2 inline-block font-semibold">Volver al evento →</Link>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <button onClick={() => router.push(`/e/${slug}`)} className="mb-6 flex items-center gap-2 text-sm text-muted transition hover:text-fg">
        <ArrowLeft className="h-4 w-4" /> Volver al evento
      </button>

      <h1 className="font-display text-3xl font-bold">Finaliza tu compra</h1>

      {/* Resumen */}
      <div className="glass mt-6 rounded-3xl p-6">
        {cart.items.map((i) => (
          <div key={i.ticketTypeId} className="flex justify-between py-1.5 text-sm">
            <span className="text-muted">
              {i.quantity}× {i.name}
              {i.seatLabels?.length ? <span className="block text-[11px] text-muted/70">{i.seatLabels.join(" · ")}</span> : null}
            </span>
            <span>{money(i.price_cents * i.quantity, cart.currency)}</span>
          </div>
        ))}
        <div className="mt-3 space-y-1.5 border-t border-line pt-3 text-sm">
          <div className="flex justify-between text-muted"><span>Subtotal</span><span>{money(totals.gross, cart.currency)}</span></div>
          {totals.discount > 0 && (
            <div className="flex justify-between text-emerald-300">
              <span>Descuento {promo?.code ? `(${promo.code})` : ""}</span>
              <span>−{money(totals.discount, cart.currency)}</span>
            </div>
          )}
          {totals.fee > 0 && (
            <div className="flex justify-between text-muted">
              <span>Comisión de servicio <span className="text-[11px]">(incluye procesamiento de pago)</span></span>
              <span>{money(totals.fee, cart.currency)}</span>
            </div>
          )}
          {totals.servicesTotal > 0 && (
            <div className="flex justify-between text-muted"><span>Extras</span><span>{money(totals.servicesTotal, cart.currency)}</span></div>
          )}
          <div className="flex justify-between font-display text-lg font-bold">
            <span>Total</span><span className="text-gold">{money(totals.total, cart.currency)}</span>
          </div>
        </div>

        {/* Extras / servicios */}
        {!clientSecret && services.length > 0 && (
          <div className="mt-4 border-t border-line pt-4">
            <div className="mb-2 text-sm font-medium">Agrega extras</div>
            <div className="space-y-2">
              {services.map((s) => {
                const n = svcQty[s.id] ?? 0;
                return (
                  <div key={s.id} className="flex items-center justify-between rounded-xl border border-line bg-surface/40 px-3 py-2 text-sm">
                    <span>{KIND_EMOJI[s.kind] ?? "✨"} {s.name} <span className="text-gold">{money(s.price_cents, cart.currency)}</span></span>
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={() => setSvcQty((q) => ({ ...q, [s.id]: Math.max(0, n - 1) }))} disabled={n === 0}
                        className="grid h-7 w-7 place-items-center rounded-full border border-line disabled:opacity-30">−</button>
                      <span className="w-5 text-center tabular-nums">{n}</span>
                      <button type="button" onClick={() => setSvcQty((q) => ({ ...q, [s.id]: Math.min(s.max_per_order, n + 1) }))} disabled={n >= s.max_per_order}
                        className="brand-gradient grid h-7 w-7 place-items-center rounded-full text-ink disabled:opacity-30">+</button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Promo code */}
        {!clientSecret && (
          <div className="mt-4 border-t border-line pt-4">
            <div className="flex gap-2">
              <input
                value={promoInput}
                onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
                placeholder="¿Tienes un código?"
                className="flex-1 rounded-xl border border-line bg-surface/60 px-3 py-2.5 text-sm uppercase outline-none focus:border-fuchsia/60"
              />
              <button
                type="button" onClick={applyPromo} disabled={promoLoading || !promoInput.trim()}
                className="glass rounded-xl px-4 text-sm font-semibold transition hover:border-white/20 disabled:opacity-50"
              >
                {promoLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Aplicar"}
              </button>
            </div>
            {promoMsg && <p className={`mt-2 text-xs ${promo ? "text-emerald-300" : "text-fuchsia"}`}>{promoMsg}</p>}
          </div>
        )}
      </div>

      {/* Paso email → pago */}
      {!clientSecret ? (
        <form onSubmit={startPayment} className="mt-6 space-y-4">
          <h2 className="font-display text-lg font-semibold">Datos del comprador</h2>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1.5 block text-xs text-muted">Nombre *</label>
              <input required value={firstName} onChange={(e) => setFirstName(e.target.value)} maxLength={60} placeholder="María"
                className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60" />
            </div>
            <div>
              <label className="mb-1.5 block text-xs text-muted">Apellido *</label>
              <input required value={lastName} onChange={(e) => setLastName(e.target.value)} maxLength={60} placeholder="González"
                className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1.5 block text-xs text-muted">Ciudad *</label>
              <input required value={city} onChange={(e) => setCity(e.target.value)} maxLength={80} placeholder="Salta"
                className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60" />
            </div>
            <div>
              <label className="mb-1.5 block text-xs text-muted">País *</label>
              <input required value={country} onChange={(e) => setCountry(e.target.value)} maxLength={60} placeholder="Argentina"
                className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60" />
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs text-muted">Correo (te enviaremos los boletos) *</label>
            <input
              type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder="tu@correo.com"
              className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs text-muted">WhatsApp (opcional)</label>
            <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} placeholder="+54 9 387 123 4567"
              className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60" />
          </div>
          {/* Registro de asistentes: un boleto personalizado por persona */}
          <section aria-labelledby="asistentes-titulo" className="space-y-3 border-t border-line pt-5">
            <div>
              <h2 id="asistentes-titulo" className="flex items-center gap-2 font-display text-lg font-semibold">
                <Users className="h-5 w-5 text-gold" /> Registro de asistentes
              </h2>
              <p className="mt-1 text-sm text-muted">Completa los datos de cada persona que asistirá al evento.</p>
            </div>
            {slots.map((slot, i) => {
              const p = people[i] ?? { firstName: "", lastName: "" };
              const fe = showErrors ? nameFieldError(p.firstName) : null;
              const le = showErrors ? nameFieldError(p.lastName) : null;
              return (
                <fieldset key={i} className="glass rounded-2xl p-4">
                  <legend className="sr-only">Boleto {slot.index} — Asistente {slot.index}</legend>
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm font-semibold">
                      Boleto {slot.index} — Asistente {slot.index}
                      <span className="ml-2 text-xs font-normal text-muted">{slot.typeName}</span>
                    </div>
                    {i === 0 && (firstName || lastName) && (
                      <button type="button" onClick={() => setPeople((prev) => prev.map((x, j) => (j === 0 ? { firstName, lastName } : x)))}
                        className="flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-muted transition hover:border-white/20 hover:text-fg">
                        <UserCheck className="h-3.5 w-3.5" /> Usar mis datos
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor={`att-${i}-first`} className="mb-1.5 block text-xs text-muted">Nombre(s) *</label>
                      <input id={`att-${i}-first`} required value={p.firstName} maxLength={MAX_NAME_LENGTH} autoComplete="off"
                        aria-invalid={!!fe} aria-describedby={fe ? `att-${i}-first-err` : undefined}
                        onChange={(e) => setPerson(i, "firstName", e.target.value)}
                        className={`w-full rounded-xl border bg-surface/60 px-4 py-3 text-base outline-none focus:border-fuchsia/60 sm:text-sm ${fe ? "border-fuchsia" : "border-line"}`} />
                      {fe && <p id={`att-${i}-first-err`} className="mt-1 text-xs text-fuchsia">{fe}</p>}
                    </div>
                    <div>
                      <label htmlFor={`att-${i}-last`} className="mb-1.5 block text-xs text-muted">Apellido(s) *</label>
                      <input id={`att-${i}-last`} required value={p.lastName} maxLength={MAX_NAME_LENGTH} autoComplete="off"
                        aria-invalid={!!le} aria-describedby={le ? `att-${i}-last-err` : undefined}
                        onChange={(e) => setPerson(i, "lastName", e.target.value)}
                        className={`w-full rounded-xl border bg-surface/60 px-4 py-3 text-base outline-none focus:border-fuchsia/60 sm:text-sm ${le ? "border-fuchsia" : "border-line"}`} />
                      {le && <p id={`att-${i}-last-err`} className="mt-1 text-xs text-fuchsia">{le}</p>}
                    </div>
                  </div>
                </fieldset>
              );
            })}
            <p className="text-xs text-muted">Se generará un boleto personalizado por cada asistente.</p>
          </section>

          {customFields.map((f) => (
            <div key={f.key}>
              <label className="mb-1.5 block text-xs text-muted">{f.label}{f.required ? " *" : ""}</label>
              {f.type === "select" ? (
                <select
                  required={f.required}
                  value={customData[f.key] ?? ""}
                  onChange={(e) => setCustomData((d) => ({ ...d, [f.key]: e.target.value }))}
                  className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60"
                >
                  <option value="">Selecciona…</option>
                  {(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              ) : (
                <input
                  type={f.type === "tel" ? "tel" : f.type === "email" ? "email" : "text"}
                  required={f.required}
                  maxLength={500}
                  value={customData[f.key] ?? ""}
                  onChange={(e) => setCustomData((d) => ({ ...d, [f.key]: e.target.value }))}
                  className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm outline-none focus:border-fuchsia/60"
                />
              )}
            </div>
          ))}
          <div>
            <label className="mb-1.5 block text-xs text-muted">Código de presale (si aplica)</label>
            <input
              value={presaleCode} onChange={(e) => setPresaleCode(e.target.value.toUpperCase())}
              placeholder="Acceso anticipado"
              className="w-full rounded-xl border border-line bg-surface/60 px-4 py-3 text-sm uppercase outline-none focus:border-fuchsia/60"
            />
          </div>
          {error && <p role="alert" className="text-sm text-fuchsia">{error}</p>}
          {missingPeople > 0 && (
            <p className="text-center text-xs text-muted">
              Falta{missingPeople === 1 ? "" : "n"} {missingPeople} asistente{missingPeople === 1 ? "" : "s"} por completar.
            </p>
          )}
          <button
            type="submit" disabled={loading || missingPeople > 0}
            className="brand-gradient flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 font-semibold text-ink transition hover:scale-[1.01] disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
            {totals.total <= 0 ? "Registrarme gratis" : "Continuar al pago seguro"}
          </button>
          <p className="flex items-center justify-center gap-1.5 text-center text-xs text-muted">
            <ShieldCheck className="h-3.5 w-3.5 text-gold" />
            {totals.total <= 0 ? "Recibirás tus boletos por correo al instante" : "Boletos reservados 10 min mientras pagas"}
          </p>
        </form>
      ) : (
        <Elements stripe={getStripePromise(connectedAccountId)} options={{ clientSecret, appearance: { theme: "night", variables: { colorPrimary: "#d6219b" } } }}>
          <PayForm slug={slug} total={money(totals.total, cart.currency)} />
        </Elements>
      )}
    </main>
  );
}

function PayForm({ slug, total }: { slug: string; total: string }) {
  const stripe = useStripe();
  const elements = useElements();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function pay(e: React.FormEvent) {
    e.preventDefault();
    if (!stripe || !elements) return;
    setLoading(true);
    setError(null);
    const { error } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: `${window.location.origin}/e/${slug}/gracias` },
    });
    if (error) { setError(error.message ?? "Error al procesar el pago"); setLoading(false); }
  }

  return (
    <form onSubmit={pay} className="mt-6 space-y-4">
      <div className="glass rounded-3xl p-6">
        <PaymentElement />
      </div>
      {error && <p className="text-sm text-fuchsia">{error}</p>}
      <button
        type="submit" disabled={!stripe || loading}
        className="brand-gradient flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 font-semibold text-ink transition hover:scale-[1.01] disabled:opacity-50"
      >
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
        Pagar {total}
      </button>
      <p className="text-center text-[11px] text-muted">
        Al pagar aceptas los <a href="/terminos" target="_blank" className="underline">Términos</a> y la{" "}
        <a href="/privacidad" target="_blank" className="underline">Privacidad</a>. Reembolsos según la{" "}
        <a href="/reembolsos" target="_blank" className="underline">política del evento</a>.
      </p>
    </form>
  );
}
