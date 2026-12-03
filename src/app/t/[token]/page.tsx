"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { ShieldCheck, Loader2, RefreshCw, Send, Tag, Image as ImageIcon, Calendar, Share2, Download } from "lucide-react";
import { SellerPayoutButton } from "@/components/resale/SellerPayoutButton";

interface TicketEvent { title: string; slug: string; startsAt: string; endsAt: string; timezone: string; coverImage: string | null; typeName: string | null; }

function fmtWhen(iso: string, tz: string) {
  try {
    return new Date(iso).toLocaleString("es-MX", { weekday: "short", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: tz || "America/Mexico_City" });
  } catch { return ""; }
}

export default function MobileTicketPage() {
  const { token } = useParams<{ token: string }>();
  const [payload, setPayload] = useState<string | null>(null);
  const [secsLeft, setSecsLeft] = useState(15);
  const [error, setError] = useState(false);
  const [brand, setBrand] = useState<{ name: string; logoUrl: string | null; whiteLabel: boolean } | null>(null);
  const [ev, setEv] = useState<TicketEvent | null>(null);
  const [holder, setHolder] = useState<{ name: string | null; number: string | null }>({ name: null, number: null });
  // Gestión: transferir / revender
  const [open, setOpen] = useState<"none" | "transfer" | "resale">("none");
  const [toEmail, setToEmail] = useState("");
  const [price, setPrice] = useState("");
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [transferred, setTransferred] = useState(false);
  const [listed, setListed] = useState(false);
  const [needsConnect, setNeedsConnect] = useState(false);
  const [busy, setBusy] = useState(false);

  async function doTransfer() {
    setBusy(true); setActionMsg(null);
    const res = await fetch("/api/ticket/transfer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, toEmail }) });
    const data = await res.json(); setBusy(false);
    if (!res.ok) { setActionMsg(data.error || "Error"); return; }
    setTransferred(true);
  }
  async function doList() {
    setBusy(true); setActionMsg(null); setNeedsConnect(false);
    const res = await fetch("/api/ticket/list", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, priceCents: Math.round(Number(price) * 100) }) });
    const data = await res.json(); setBusy(false);
    if (res.ok) { setListed(true); setActionMsg("✅ En reventa al precio justo. El dinero te llega directo a tu cuenta cuando se venda."); }
    else if (data.code === "SELLER_NOT_CONNECTED") { setNeedsConnect(true); setActionMsg(data.error); }
    else setActionMsg(data.error || "Error");
  }

  async function refresh() {
    try {
      const res = await fetch(`/api/ticket/code?token=${encodeURIComponent(token)}`);
      const data = await res.json();
      if (!res.ok || !data.payload) { setError(true); return; }
      setPayload(data.payload);
      if (data.brand) setBrand(data.brand);
      if (data.event) setEv(data.event);
      setHolder({ name: data.attendeeName ?? null, number: data.ticketNumber ?? null });
      setSecsLeft(15);
    } catch { setError(true); }
  }

  function shareTicket() {
    const url = typeof window !== "undefined" ? window.location.href : "";
    const text = `🎟️ ${holder.name ? `${holder.name}, este es tu boleto` : "Boleto"} para ${ev?.title ?? "el evento"}: ${url}`;
    if (typeof navigator !== "undefined" && navigator.share) {
      navigator.share({ title: ev?.title ?? "Mi boleto", text, url }).catch(() => {});
    } else {
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
    }
  }

  useEffect(() => { refresh(); const id = setInterval(refresh, 15000); return () => clearInterval(id); }, [token]);
  useEffect(() => { const id = setInterval(() => setSecsLeft((s) => (s > 0 ? s - 1 : 0)), 1000); return () => clearInterval(id); }, []);

  return (
    <main className="grid min-h-screen place-items-center px-6">
      <div className="glass w-full max-w-sm rounded-3xl p-7 text-center">
        <div className="mb-1 flex items-center justify-center gap-2 font-display text-lg font-bold">
          {brand?.logoUrl ? (
            <img src={brand.logoUrl} alt={brand.name} className="max-h-9 max-w-[160px] object-contain" />
          ) : brand?.whiteLabel ? (
            <span>{brand.name}</span>
          ) : (
            <><span className="brand-gradient grid h-7 w-7 place-items-center rounded-lg text-ink text-xs">SP</span> ShaarPass</>
          )}
        </div>
        <p className="mb-5 text-xs text-muted">Boleto personal · preséntalo en la entrada</p>

        {holder.name && (
          <div className="mb-4 rounded-2xl border border-line bg-surface/40 px-4 py-3">
            <div className="text-[11px] uppercase tracking-wide text-muted">Asistente</div>
            <div className="font-display text-xl font-bold leading-tight">{holder.name}</div>
            {holder.number && <div className="mt-0.5 font-mono text-xs text-gold">N.º {holder.number}</div>}
          </div>
        )}

        {/* Diseño oficial del evento */}
        {ev && (
          <div className="mb-5 overflow-hidden rounded-2xl border border-line text-left">
            {ev.coverImage ? (
              <a href={`/e/${ev.slug}`} className="block">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={ev.coverImage} alt={ev.title} className="aspect-[16/9] w-full object-cover" />
              </a>
            ) : null}
            <div className="p-3.5">
              <div className="font-display text-base font-semibold leading-tight">{ev.title}</div>
              <div className="mt-1 flex items-center gap-1.5 text-xs text-muted">
                <Calendar className="h-3.5 w-3.5 shrink-0" />
                <span className="capitalize">{fmtWhen(ev.startsAt, ev.timezone)}</span>
                {ev.typeName ? <span className="text-muted/70">· {ev.typeName}</span> : null}
              </div>
              <a href={`/e/${ev.slug}`} className="mt-2.5 inline-flex items-center gap-1.5 text-xs font-semibold text-gold transition hover:opacity-80">
                <ImageIcon className="h-3.5 w-3.5" /> Ver diseño del evento
              </a>
            </div>
          </div>
        )}

        {error ? (
          <p className="py-16 text-sm text-fuchsia">Boleto no encontrado.</p>
        ) : !payload ? (
          <div className="grid h-64 place-items-center"><Loader2 className="h-8 w-8 animate-spin text-muted" /></div>
        ) : (
          <>
            <div className="mx-auto w-fit rounded-2xl bg-white p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/api/qr?token=${encodeURIComponent(payload)}`} alt="QR" width={240} height={240} />
            </div>
            <div className="mt-4 flex items-center justify-center gap-2 text-sm text-gold">
              <RefreshCw className="h-4 w-4" /> Se actualiza en {secsLeft}s
            </div>
          </>
        )}

        <p className="mt-5 flex items-center justify-center gap-1.5 text-xs text-muted">
          <ShieldCheck className="h-3.5 w-3.5 text-gold" /> Código seguro que rota cada 15s · una captura no sirve
        </p>

        {payload && (
          <button onClick={shareTicket}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl border border-line py-3 text-sm font-medium transition hover:border-white/20">
            <Share2 className="h-4 w-4" /> Enviar boleto por WhatsApp
          </button>
        )}
        {payload && (
          <a href={`/api/ticket/pdf?token=${encodeURIComponent(token)}`}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-2xl border border-line py-3 text-sm font-medium transition hover:border-white/20">
            <Download className="h-4 w-4" /> Descargar boleto (PDF)
          </a>
        )}

        {/* Gestión del boleto */}
        {transferred ? (
          <div className="mt-5 rounded-2xl bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
            ✅ Boleto transferido. El nuevo dueño recibió su enlace. Este ya no es válido.
          </div>
        ) : payload && (
          <div className="mt-5 border-t border-line pt-4 text-left">
            <div className="mb-2 flex gap-2">
              <button onClick={() => setOpen(open === "transfer" ? "none" : "transfer")} className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-line py-2 text-sm transition hover:border-white/20"><Send className="h-4 w-4" /> Transferir</button>
              <button onClick={() => setOpen(open === "resale" ? "none" : "resale")} className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-line py-2 text-sm transition hover:border-white/20"><Tag className="h-4 w-4" /> Revender</button>
            </div>
            {open === "transfer" && (
              <div className="flex gap-2">
                <input type="email" value={toEmail} onChange={(e) => setToEmail(e.target.value)} placeholder="correo del amigo"
                  className="flex-1 rounded-xl border border-line bg-surface/60 px-3 py-2.5 text-sm outline-none focus:border-fuchsia/60" />
                <button onClick={doTransfer} disabled={busy || !toEmail} className="brand-gradient rounded-xl px-4 text-sm font-semibold text-ink disabled:opacity-50">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Enviar"}</button>
              </div>
            )}
            {open === "resale" && (
              <div className="flex gap-2">
                <input type="number" min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="precio (≤ original)"
                  className="flex-1 rounded-xl border border-line bg-surface/60 px-3 py-2.5 text-sm outline-none focus:border-fuchsia/60" />
                <button onClick={doList} disabled={busy || !price} className="brand-gradient rounded-xl px-4 text-sm font-semibold text-ink disabled:opacity-50">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Listar"}</button>
              </div>
            )}
            {actionMsg && <p className="mt-2 text-xs text-muted">{actionMsg}</p>}
            {/* Modelo nuevo: el vendedor conecta ANTES de publicar (cargo directo). */}
            {needsConnect && <SellerPayoutButton token={token} label="Conectar mi cuenta para revender" />}
            <p className="mt-2 text-center text-[11px] text-muted">Reventa topada al precio original · sin scalping · el pago llega directo a tu cuenta</p>
          </div>
        )}
      </div>
    </main>
  );
}
