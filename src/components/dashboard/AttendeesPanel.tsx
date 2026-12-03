"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, Loader2, Mail, Pencil, Search, Users, X } from "lucide-react";
import type { AdminTicketRow } from "@/app/api/dashboard/events/[id]/tickets/route";
import { nameFieldError } from "@/lib/ticketing/attendees";

type StatusFilter = "all" | "pending" | "checked_in" | "inactive";

const TICKET_STATUS: Record<string, { label: string; cls: string }> = {
  valid: { label: "Pendiente de ingreso", cls: "bg-emerald-500/10 text-emerald-300" },
  checked_in: { label: "Ingresó", cls: "bg-gold/10 text-gold" },
  void: { label: "Anulado", cls: "bg-fuchsia/10 text-fuchsia" },
  refunded: { label: "Reembolsado", cls: "bg-fuchsia/10 text-fuchsia" },
};
const PAY_LABEL: Record<string, string> = {
  paid: "Pagado", pending: "Pendiente", awaiting_payment: "Pendiente de pago", failed: "Rechazado", refunded: "Reembolsado", cancelled: "Cancelado",
};

const norm = (v: string | null | undefined) =>
  (v ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";

/**
 * Un registro por asistente (boleto). Las estadísticas cuentan PERSONAS, no compras.
 * Corregir nombre / reenviar solo si el rol lo permite (el servidor lo vuelve a verificar).
 */
export function AttendeesPanel({ eventId }: { eventId: string }) {
  const [rows, setRows] = useState<AdminTicketRow[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [type, setType] = useState("all");
  const [editing, setEditing] = useState<string | null>(null);
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ id: string; text: string; ok: boolean } | null>(null);
  const [limit, setLimit] = useState(50);

  useEffect(() => {
    let alive = true;
    fetch(`/api/dashboard/events/${eventId}/tickets`, { cache: "no-store" })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || "No se pudieron cargar los asistentes");
        if (alive) { setRows(d.rows); setCanEdit(!!d.canEdit); }
      })
      .catch((e) => alive && setLoadError((e as Error).message));
    return () => { alive = false; };
  }, [eventId]);

  const types = useMemo(() => Array.from(new Set((rows ?? []).map((r) => r.typeName))).sort(), [rows]);

  const stats = useMemo(() => {
    const active = (rows ?? []).filter((r) => r.status === "valid" || r.status === "checked_in");
    return {
      inscritos: active.length,
      ingresaron: active.filter((r) => r.status === "checked_in").length,
      pendientes: active.filter((r) => r.status === "valid").length,
      compras: new Set(active.map((r) => r.orderId)).size,
    };
  }, [rows]);

  const visible = useMemo(() => {
    const q = norm(query.trim());
    return (rows ?? []).filter((r) => {
      if (type !== "all" && r.typeName !== type) return false;
      if (status === "pending" && r.status !== "valid") return false;
      if (status === "checked_in" && r.status !== "checked_in") return false;
      if (status === "inactive" && (r.status === "valid" || r.status === "checked_in")) return false;
      if (!q) return true;
      return [r.attendeeName, r.buyerName, r.buyerEmail, r.ticketNumber, r.orderRef].some((v) => norm(v).includes(q));
    });
  }, [rows, query, status, type]);

  function startEdit(r: AdminTicketRow) {
    const parts = r.hasAttendee ? r.attendeeName.split(" ") : [];
    setEditing(r.id); setMsg(null);
    setFirst(parts.length > 1 ? parts.slice(0, Math.ceil(parts.length / 2)).join(" ") : parts[0] ?? "");
    setLast(parts.length > 1 ? parts.slice(Math.ceil(parts.length / 2)).join(" ") : "");
  }

  async function saveName(id: string) {
    const e1 = nameFieldError(first), e2 = nameFieldError(last);
    if (e1 || e2) { setMsg({ id, text: e1 ? `Nombre(s): ${e1}` : `Apellido(s): ${e2}`, ok: false }); return; }
    setBusy(id); setMsg(null);
    try {
      const r = await fetch(`/api/dashboard/tickets/${id}/attendee`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstName: first, lastName: last }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "No se pudo guardar");
      setRows((rs) => rs!.map((x) => (x.id === id ? { ...x, attendeeName: d.attendeeName, hasAttendee: true } : x)));
      setEditing(null);
      setMsg({ id, text: "Nombre actualizado", ok: true });
    } catch (e) { setMsg({ id, text: (e as Error).message, ok: false }); }
    finally { setBusy(null); }
  }

  async function resend(r: AdminTicketRow) {
    if (!confirm(`¿Reenviar el boleto de ${r.attendeeName || "este asistente"} a ${r.buyerEmail}?`)) return;
    setBusy(r.id); setMsg(null);
    try {
      const res = await fetch(`/api/dashboard/tickets/${r.id}/resend`, { method: "POST" });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "No se pudo reenviar");
      setMsg({ id: r.id, text: `Reenviado a ${d.to}`, ok: true });
    } catch (e) { setMsg({ id: r.id, text: (e as Error).message, ok: false }); }
    finally { setBusy(null); }
  }

  return (
    <div className="glass rounded-3xl p-4 sm:p-6">
      <div className="mb-4 flex items-center gap-2">
        <Users className="h-5 w-5 text-gold" />
        <h2 className="font-display text-lg font-semibold">Asistentes</h2>
        <span className="text-xs text-muted">un registro por persona</span>
      </div>

      {loadError ? (
        <p className="text-sm text-fuchsia">{loadError}</p>
      ) : rows === null ? (
        <p className="flex items-center gap-2 text-sm text-muted"><Loader2 className="h-4 w-4 animate-spin" /> Cargando asistentes…</p>
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {([
              ["Inscritos", stats.inscritos], ["Ingresaron", stats.ingresaron],
              ["Pendientes", stats.pendientes], ["Compras", stats.compras],
            ] as const).map(([k, v]) => (
              <div key={k} className="rounded-2xl border border-line bg-surface/40 px-3 py-2">
                <div className="text-[11px] uppercase tracking-wide text-muted">{k}</div>
                <div className="font-display text-xl font-semibold">{v}</div>
              </div>
            ))}
          </div>

          <div className="mb-4 flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 basis-full sm:basis-auto">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <input
                value={query} onChange={(e) => { setQuery(e.target.value); setLimit(50); }}
                placeholder="Buscar asistente, comprador, N.º de boleto u orden" aria-label="Buscar asistentes"
                className="w-full rounded-full border border-line bg-surface/40 py-2 pl-9 pr-4 text-sm"
              />
            </div>
            <select value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)} aria-label="Filtrar por asistencia"
              className="rounded-full border border-line bg-surface/40 px-3 py-2 text-sm">
              <option value="all">Todos</option>
              <option value="pending">Pendientes de ingreso</option>
              <option value="checked_in">Ingresaron</option>
              <option value="inactive">Anulados / reembolsados</option>
            </select>
            {types.length > 1 && (
              <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Filtrar por categoría"
                className="rounded-full border border-line bg-surface/40 px-3 py-2 text-sm">
                <option value="all">Todas las categorías</option>
                {types.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            )}
            <span className="text-xs text-muted">{visible.length} de {rows.length}</span>
          </div>

          {rows.length === 0 ? (
            <p className="text-sm text-muted">Aún no hay asistentes inscritos.</p>
          ) : visible.length === 0 ? (
            <p className="text-sm text-muted">Ningún asistente coincide con los filtros.</p>
          ) : (
            <ul className="space-y-2">
              {visible.slice(0, limit).map((r) => {
                const st = TICKET_STATUS[r.status] ?? { label: r.status, cls: "bg-surface-2 text-muted" };
                const active = r.status === "valid" || r.status === "checked_in";
                return (
                  <li key={r.id} className="rounded-2xl border border-line bg-surface/40 px-4 py-3 text-sm">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        {editing === r.id ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <input value={first} onChange={(e) => setFirst(e.target.value)} placeholder="Nombre(s)" aria-label="Nombre(s)"
                              className="min-w-0 flex-1 rounded-lg border border-line bg-surface/60 px-3 py-1.5 text-sm" />
                            <input value={last} onChange={(e) => setLast(e.target.value)} placeholder="Apellido(s)" aria-label="Apellido(s)"
                              className="min-w-0 flex-1 rounded-lg border border-line bg-surface/60 px-3 py-1.5 text-sm" />
                            <button onClick={() => saveName(r.id)} disabled={busy === r.id} aria-label="Guardar nombre"
                              className="grid h-8 w-8 place-items-center rounded-lg border border-emerald-400/40 text-emerald-300 disabled:opacity-50">
                              {busy === r.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                            </button>
                            <button onClick={() => setEditing(null)} aria-label="Cancelar"
                              className="grid h-8 w-8 place-items-center rounded-lg border border-line text-muted">
                              <X className="h-4 w-4" />
                            </button>
                          </div>
                        ) : (
                          <div className="font-medium">
                            {r.attendeeName || "Sin nombre"}
                            {!r.hasAttendee && <span className="ml-2 text-[11px] font-normal text-gold">(nombre del comprador)</span>}
                          </div>
                        )}
                        <div className="mt-0.5 text-xs text-muted">
                          {r.typeName}{r.ticketNumber && <> · <span className="font-mono text-gold">{r.ticketNumber}</span></>}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted">
                          Orden {r.orderRef} · Comprador: {r.buyerName || r.buyerEmail || "—"} · Pago: {PAY_LABEL[r.paymentStatus] ?? r.paymentStatus}
                        </div>
                        <div className="text-[11px] text-muted/70">
                          Inscrito {fmt(r.registeredAt)}{r.checkedInAt && ` · Ingresó ${fmt(r.checkedInAt)}`}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${st.cls}`}>{st.label}</span>
                        {canEdit && active && editing !== r.id && (
                          <>
                            <button onClick={() => startEdit(r)} aria-label="Corregir nombre" title="Corregir nombre"
                              className="grid h-8 w-8 place-items-center rounded-lg border border-line text-muted transition hover:border-white/20">
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button onClick={() => resend(r)} disabled={busy === r.id} aria-label="Reenviar boleto" title="Reenviar boleto"
                              className="grid h-8 w-8 place-items-center rounded-lg border border-line text-muted transition hover:border-white/20 disabled:opacity-50">
                              {busy === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Mail className="h-3.5 w-3.5" />}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    {msg?.id === r.id && (
                      <p className={`mt-2 text-xs ${msg.ok ? "text-emerald-300" : "text-fuchsia"}`}>{msg.text}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {visible.length > limit && (
            <button onClick={() => setLimit((l) => l + 100)}
              className="mt-3 w-full rounded-2xl border border-line py-2 text-sm text-muted transition hover:border-white/20">
              Ver más ({visible.length - limit} restantes)
            </button>
          )}
        </>
      )}
    </div>
  );
}
