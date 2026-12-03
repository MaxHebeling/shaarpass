import { Resend } from "resend";
import { money } from "@/lib/money";
import { escapeHtml as e } from "@/lib/html";

export interface EmailTicket {
  qr_token: string;
  typeName: string;
  /** Persona a la que pertenece el boleto (inscripción individual). */
  attendeeName?: string | null;
  /** Número de boleto único (SP-XXXX-XXXX-XXXX). */
  ticketNumber?: string | null;
}

export interface SendTicketsParams {
  to: string;
  eventTitle: string;
  eventDate: string;
  currency: string;
  totalCents: number;
  tickets: EmailTicket[];
  safetix?: boolean;
  // Diseño del evento.
  coverImage?: string | null;
  eventSlug?: string | null;
  // Marca del organizador (white-label).
  logoUrl?: string | null;
  brand?: string | null;
  whiteLabel?: boolean;
  /** Enlace para registrar asistentes/acompañantes (solo eventos con módulo de Protocolo). */
  attendeesUrl?: string | null;
  /** Página de la compra: ver y volver a descargar todos los boletos. */
  orderUrl?: string | null;
  /** PDF con todos los boletos (una página por asistente). */
  allPdfUrl?: string | null;
}

/** Envía los boletos con QR por email (Resend). No-op si no hay key configurada. */
export async function sendTicketEmail(p: SendTicketsParams): Promise<{ sent: boolean; reason?: string }> {
  const key = process.env.RESEND_API_KEY;
  if (!key || key.includes("REEMPLAZA")) {
    console.warn("[email] RESEND_API_KEY no configurada — se omite el envío.");
    return { sent: false, reason: "no_key" };
  }
  const base = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3007";
  const resend = new Resend(key);

  const many = p.tickets.length > 1;
  const ticketsHtml = p.tickets
    .map((t, i) => {
      const ticketUrl = `${base}/t/${encodeURIComponent(t.qr_token)}`;
      const pdfUrl = `${base}/api/ticket/pdf?token=${encodeURIComponent(t.qr_token)}`;
      const shareText = `🎟️ ${t.attendeeName ? `${t.attendeeName}, ` : ""}este es tu boleto para ${p.eventTitle}: ${ticketUrl}`;
      const waUrl = `https://wa.me/?text=${encodeURIComponent(shareText)}`;
      const head = `
        <div style="color:#9a9ab0;font-size:12px;text-transform:uppercase;letter-spacing:.05em">${many ? `Boleto ${i + 1} · ` : ""}${e(t.typeName)}</div>
        ${t.attendeeName ? `<div style="color:#f4f4f7;font-size:18px;font-weight:700;margin-top:6px">${e(t.attendeeName)}</div>` : ""}
        ${t.ticketNumber ? `<div style="color:#f5c451;font-size:12px;font-family:monospace;margin-top:4px">N.º ${e(t.ticketNumber)}</div>` : ""}`;
      const qr = p.safetix
        ? `<a href="${ticketUrl}" style="display:inline-block;margin-top:12px;background:linear-gradient(110deg,#a855f7,#d6219b,#f5c451);color:#08080c;font-weight:700;text-decoration:none;padding:12px 20px;border-radius:12px">Ver boleto seguro</a>
           <div style="color:#6b6b80;font-size:11px;margin-top:10px">🔒 QR rotativo · ábrelo en la entrada</div>`
        : `<img src="${base}/api/qr?token=${encodeURIComponent(t.qr_token)}" alt="QR" width="180" height="180" style="margin:12px auto;border-radius:12px;background:#fff;padding:8px" />`;
      const actions = `
        <div style="margin-top:12px;font-size:13px">
          <a href="${pdfUrl}" style="color:#f5c451;text-decoration:none;font-weight:600">⬇ Descargar PDF</a>
          <span style="color:#3a3a4f"> · </span>
          <a href="${waUrl}" style="color:#25d366;text-decoration:none;font-weight:600">Enviar por WhatsApp</a>
        </div>`;
      return `
      <div style="border:1px solid #26263a;border-radius:16px;padding:20px;margin:12px 0;background:#14141f;text-align:center">
        ${head}${qr}${actions}
      </div>`;
    })
    .join("");

  const allHtml = p.allPdfUrl || p.orderUrl
    ? `<div style="margin:8px 0 4px;text-align:center">
        ${p.allPdfUrl ? `<a href="${p.allPdfUrl}" style="display:inline-block;background:#f5c451;color:#08080c;font-weight:700;text-decoration:none;padding:11px 18px;border-radius:12px;margin:4px">⬇ Descargar ${many ? `los ${p.tickets.length} boletos` : "boleto"} (PDF)</a>` : ""}
        ${p.orderUrl ? `<a href="${p.orderUrl}" style="display:inline-block;border:1px solid #3a3a4f;color:#f4f4f7;text-decoration:none;padding:10px 18px;border-radius:12px;margin:4px">Ver mi compra</a>` : ""}
      </div>`
    : "";

  const logoHtml = p.logoUrl
    ? `<img src="${p.logoUrl}" alt="${e(p.brand ?? "")}" style="max-height:48px;max-width:180px;margin:0 0 16px;display:block" />`
    : "";

  // Diseño oficial del evento (imagen responsiva) + enlace para verlo en grande.
  const eventUrl = p.eventSlug ? `${base}/e/${p.eventSlug}` : null;
  const coverHtml = p.coverImage
    ? `<a href="${eventUrl ?? "#"}" style="text-decoration:none">
         <img src="${p.coverImage}" alt="${e(p.eventTitle)}" width="100%" style="width:100%;max-width:456px;height:auto;border-radius:16px;display:block;margin:0 0 18px" />
       </a>`
    : "";
  const seeDesignHtml = eventUrl
    ? `<a href="${eventUrl}" style="display:inline-block;margin:4px 0 20px;color:#f5c451;font-weight:600;font-size:14px;text-decoration:none">🎨 Ver diseño del evento →</a>`
    : "";
  const footer = p.whiteLabel
    ? (p.brand ? `Enviado por ${e(p.brand)}.` : "")
    : "Enviado por ShaarPass — te quedas con más de cada boleto.";

  const html = `
  <div style="max-width:520px;margin:0 auto;font-family:system-ui,sans-serif;background:#08080c;color:#f4f4f7;padding:32px;border-radius:24px">
    ${logoHtml}
    ${coverHtml}
    <h1 style="font-size:24px;margin:0 0 4px">🎟️ Tus boletos</h1>
    <p style="color:#9a9ab0;margin:0 0 12px">${e(p.eventTitle)} · ${e(p.eventDate)}</p>
    ${seeDesignHtml}
    ${p.attendeesUrl ? `
    <div style="border:1px solid #f5c451;border-radius:16px;padding:18px;margin:16px 0;background:#1a160a">
      <div style="font-weight:700;font-size:15px;margin-bottom:6px">👥 Registra a quién usará cada boleto</div>
      <div style="color:#c9c3a8;font-size:13px;margin-bottom:12px">Indica el nombre de cada asistente (tu esposa/o, líderes, familiares…). Puedes completarlo o cambiarlo después con este mismo enlace; no necesitas volver a comprar.</div>
      <a href="${p.attendeesUrl}" style="display:inline-block;background:#f5c451;color:#08080c;font-weight:700;text-decoration:none;padding:11px 18px;border-radius:12px">Registrar asistentes</a>
    </div>` : ""}
    ${allHtml}
    ${ticketsHtml}
    <p style="color:#9a9ab0;font-size:13px;margin-top:20px">
      Total pagado: <strong style="color:#f5c451">${money(p.totalCents, p.currency)}</strong><br/>
      ${many ? "Cada boleto es personal: cada asistente presenta su propio QR en la entrada, a la hora que llegue." : "Presenta tu código QR en la entrada. ¡Nos vemos ahí!"}
    </p>
    ${footer ? `<p style="color:#6b6b80;font-size:11px;margin-top:24px">${footer}</p>` : ""}
  </div>`;

  try {
    await resend.emails.send({
      from: process.env.EMAIL_FROM ?? "ShaarPass <onboarding@resend.dev>",
      to: p.to,
      subject: `Tus boletos para ${p.eventTitle}`,
      html,
    });
    return { sent: true };
  } catch (e) {
    console.error("[email] error al enviar:", e);
    return { sent: false, reason: (e as Error).message };
  }
}
