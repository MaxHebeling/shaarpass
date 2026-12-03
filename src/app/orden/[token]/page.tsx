import { notFound } from "next/navigation";
import Link from "next/link";
import { Calendar, CheckCircle2, Download, MapPin, QrCode, ShieldCheck, Ticket, Users } from "lucide-react";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatEventWhen, loadOrderTickets, whatsappShareUrl } from "@/lib/tickets/orderTickets";

export const dynamic = "force-dynamic";
export const metadata = { title: "Mis boletos | ShaarPass", robots: { index: false, follow: false } };

const STATUS: Record<string, { label: string; cls: string }> = {
  valid: { label: "Válido", cls: "bg-emerald-500/10 text-emerald-300" },
  checked_in: { label: "Ingresó", cls: "bg-gold/10 text-gold" },
};

/**
 * Compra con todos sus boletos individuales. El manage_token (enlace del correo)
 * es la credencial: lectura con service role, sin exponer RLS. Volver aquí no
 * genera inscripciones ni QR nuevos.
 */
export default async function OrderTicketsPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ nuevo?: string }>;
}) {
  const { token } = await params;
  const { nuevo } = await searchParams;
  if (token.length < 32 || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token)) notFound();

  const db = createAdminClient();
  const b = await loadOrderTickets(db, { manageToken: token });
  if (!b) notFound();
  const { order, event, brand, tickets } = b;
  const paid = order.status === "paid";
  // Sin pago confirmado aún no hay boletos: se cuentan las personas inscritas.
  let people = tickets.length;
  if (!paid) {
    const { count } = await db.from("attendees").select("id", { count: "exact", head: true }).eq("order_id", order.id);
    people = count ?? 0;
  }
  const when = formatEventWhen(event.startsAt, event.timezone);
  const place = [event.venueName, event.venueAddress, event.city].filter(Boolean).join(" · ");

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-10 sm:px-6 sm:py-12">
      <div className="mb-3 flex items-center gap-2 text-sm font-medium text-gold">
        {brand.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={brand.logoUrl} alt={brand.name ?? ""} className="max-h-7 max-w-[140px] object-contain" />
        ) : (
          <Ticket className="h-4 w-4" />
        )}
        <span>Mis boletos</span>
      </div>

      {nuevo && paid && (
        <div className="mb-5 flex items-start gap-2 rounded-2xl bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span>¡Listo! Generamos un boleto personalizado por cada asistente. También te los enviamos por correo.</span>
        </div>
      )}

      <div className="overflow-hidden rounded-3xl border border-line">
        {event.coverImage && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={event.coverImage} alt={event.title} className="aspect-[16/9] w-full object-cover" />
        )}
        <div className="p-5">
          <h1 className="font-display text-2xl font-bold leading-tight sm:text-3xl">{event.title}</h1>
          {when && <p className="mt-2 flex items-start gap-1.5 text-sm text-muted"><Calendar className="mt-0.5 h-4 w-4 shrink-0" /><span className="capitalize">{when}</span></p>}
          {place && <p className="mt-1 flex items-start gap-1.5 text-sm text-muted"><MapPin className="mt-0.5 h-4 w-4 shrink-0" />{place}</p>}
          <p className="mt-3 flex items-center gap-1.5 text-sm text-muted">
            <Users className="h-4 w-4 text-gold" />
            {people} {people === 1 ? "asistente" : "asistentes"} · una compra, {people === 1 ? "un boleto" : "un boleto por persona"}
          </p>
        </div>
      </div>

      {!paid ? (
        <div className="glass mt-6 rounded-2xl border border-gold/20 p-4 text-sm text-gold">
          {order.status === "pending" || order.status === "awaiting_payment"
            ? "Tu pago aún no se confirma. Tus boletos aparecerán aquí (y en tu correo) en cuanto se acredite."
            : "Esta compra no tiene boletos activos."}
        </div>
      ) : tickets.length === 0 ? (
        <div className="glass mt-6 rounded-2xl p-4 text-sm text-muted">Esta compra no tiene boletos activos.</div>
      ) : (
        <>
          <a
            href={`/api/orden/${token}/pdf`}
            className="brand-gradient mt-6 flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 font-semibold text-ink transition hover:scale-[1.01]"
          >
            <Download className="h-4 w-4" />
            {tickets.length > 1 ? `Descargar los ${tickets.length} boletos (PDF)` : "Descargar boleto (PDF)"}
          </a>

          <ul className="mt-5 space-y-3">
            {tickets.map((t, i) => {
              const st = STATUS[t.status] ?? { label: t.status, cls: "bg-surface-2 text-muted" };
              return (
                <li key={t.id} className="glass rounded-2xl p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xs uppercase tracking-wide text-muted">Boleto {i + 1} · {t.typeName}</div>
                      <div className="mt-1 truncate font-display text-lg font-semibold">{t.attendeeName || "Asistente"}</div>
                      {t.ticketNumber && <div className="mt-0.5 font-mono text-xs text-gold">N.º {t.ticketNumber}</div>}
                    </div>
                    <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${st.cls}`}>{st.label}</span>
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-xs sm:text-sm">
                    <Link href={`/t/${t.qrToken}`} className="flex items-center justify-center gap-1.5 rounded-xl border border-line py-2.5 transition hover:border-white/20">
                      <QrCode className="h-4 w-4" /> Ver QR
                    </Link>
                    <a href={`/api/ticket/pdf?token=${t.qrToken}`} className="flex items-center justify-center gap-1.5 rounded-xl border border-line py-2.5 transition hover:border-white/20">
                      <Download className="h-4 w-4" /> PDF
                    </a>
                    <a href={whatsappShareUrl(t, event.title)} target="_blank" rel="noopener noreferrer"
                      className="flex items-center justify-center gap-1.5 rounded-xl border border-line py-2.5 text-emerald-300 transition hover:border-emerald-400/40">
                      WhatsApp
                    </a>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <p className="mt-6 flex items-start gap-1.5 text-xs text-muted">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gold" />
        Cada asistente entra con su propio QR, a la hora que llegue y sin necesidad de ir acompañado. Guarda este enlace: puedes volver a descargar tus boletos cuando quieras.
      </p>
    </main>
  );
}
