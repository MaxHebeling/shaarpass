/**
 * Boletos en PDF: una página por asistente (nombre, evento, fecha, lugar,
 * categoría, número de boleto, QR individual y estado), con la portada oficial
 * del evento y la marca del organizador.
 *
 * El PDF reutiliza los MISMOS tokens ya emitidos: descargarlo de nuevo no crea
 * inscripciones ni QR nuevos. En eventos con QR rotativo (SafeTix) un QR impreso
 * no sirve para entrar, así que el código del PDF abre el boleto seguro en el
 * celular (y se indica en la página).
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import QRCode from "qrcode";
import { assertPublicHttpUrl } from "@/lib/http";
import { formatEventWhen, ticketPageUrl, type OrderTicket, type OrderTicketsBundle } from "@/lib/tickets/orderTickets";

const W = 420; // A5 vertical (pt)
const H = 595;
const M = 28;

const INK = rgb(0.03, 0.03, 0.05);
const MUTED = rgb(0.42, 0.42, 0.5);
const GOLD = rgb(0.96, 0.77, 0.32);
const LINE = rgb(0.88, 0.88, 0.91);

// Caracteres extra (fuera de Latin-1) que sí codifica WinAnsi.
const WINANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
// Letras sin forma descompuesta que conviene transliterar en nombres.
const TRANSLIT: Record<string, string> = { "Ł": "L", "ł": "l", "Đ": "D", "đ": "d", "ı": "i", "Ħ": "H", "ħ": "h", "ŉ": "n" };

/** Texto seguro para las fuentes estándar del PDF (WinAnsi): conserva acentos y ñ. */
export function pdfSafe(text: string | null | undefined): string {
  let out = "";
  for (const ch of (text ?? "").normalize("NFC")) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WINANSI_EXTRA.has(ch)) { out += ch; continue; }
    if (c === 0x0a || c === 0x09) { out += " "; continue; }
    if (TRANSLIT[ch]) { out += TRANSLIT[ch]; continue; }
    // Quita diacríticos que no existen en WinAnsi (p. ej. ā → a); si no, lo omite.
    const base = ch.normalize("NFD").replace(/\p{M}/gu, "");
    const b = base.codePointAt(0);
    if (base && b !== undefined && ((b >= 0x20 && b <= 0x7e) || (b >= 0xa0 && b <= 0xff))) out += base;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** Contenido del QR: el token estático, o el enlace al boleto seguro si el evento usa QR rotativo. */
export function qrPayloadFor(qrToken: string, safetix: boolean): string {
  return safetix ? ticketPageUrl(qrToken) : qrToken;
}

const STATUS_LABEL: Record<string, string> = { valid: "VÁLIDO", checked_in: "INGRESO REGISTRADO", void: "ANULADO", refunded: "REEMBOLSADO" };

/** Divide un texto en líneas que caben en `maxWidth`. */
function wrap(text: string, font: PDFFont, size: number, maxWidth: number, maxLines = 3): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) <= maxWidth) { cur = next; continue; }
    if (cur) lines.push(cur);
    cur = w;
    if (lines.length === maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  if (lines.length === maxLines && words.join(" ") !== lines.join(" ")) {
    let last = lines[maxLines - 1];
    while (last && font.widthOfTextAtSize(`${last}…`, size) > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

/** Descarga la portada (solo JPG/PNG, ≤5 MB, host público, sin redirecciones). Best-effort. */
async function fetchCover(url: string | null): Promise<{ bytes: Uint8Array; kind: "jpg" | "png" } | null> {
  if (!url) return null;
  try {
    const safe = await assertPublicHttpUrl(url);
    if (!safe.startsWith("https://")) return null;
    const res = await fetch(safe, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > 5 * 1024 * 1024) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8) return { bytes: buf, kind: "jpg" };
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { bytes: buf, kind: "png" };
    return null; // webp/otros: el PDF sale sin portada
  } catch {
    return null;
  }
}

interface Fonts { regular: PDFFont; bold: PDFFont; mono: PDFFont }

function drawTicketPage(page: PDFPage, f: Fonts, b: OrderTicketsBundle, t: OrderTicket, index: number, total: number, cover: PDFImage | null, qr: PDFImage) {
  const { event, brand } = b;
  let y = H - M;

  // Encabezado: marca del organizador (o ShaarPass).
  const brandName = pdfSafe(brand.whiteLabel ? brand.name ?? "" : brand.name ? `${brand.name} · ShaarPass` : "ShaarPass");
  page.drawText(brandName, { x: M, y: y - 10, size: 9, font: f.bold, color: MUTED });
  const counter = total > 1 ? `Boleto ${index + 1} de ${total}` : "Boleto";
  page.drawText(counter, { x: W - M - f.regular.widthOfTextAtSize(counter, 9), y: y - 10, size: 9, font: f.regular, color: MUTED });
  y -= 22;

  // Portada oficial (16:9).
  const boxW = W - 2 * M;
  if (cover) {
    const boxH = boxW * 9 / 16;
    page.drawRectangle({ x: M, y: y - boxH, width: boxW, height: boxH, color: INK });
    const s = Math.min(boxW / cover.width, boxH / cover.height);
    const iw = cover.width * s, ih = cover.height * s;
    page.drawImage(cover, { x: M + (boxW - iw) / 2, y: y - boxH + (boxH - ih) / 2, width: iw, height: ih });
    y -= boxH + 16;
  } else {
    page.drawRectangle({ x: M, y: y - 4, width: boxW, height: 4, color: GOLD });
    y -= 20;
  }

  // Evento.
  for (const line of wrap(pdfSafe(event.title), f.bold, 16, boxW, 2)) {
    page.drawText(line, { x: M, y: y - 14, size: 16, font: f.bold, color: INK });
    y -= 20;
  }
  const when = pdfSafe(formatEventWhen(event.startsAt, event.timezone));
  if (when) { page.drawText(when.charAt(0).toUpperCase() + when.slice(1), { x: M, y: y - 10, size: 10, font: f.regular, color: INK }); y -= 15; }
  const place = pdfSafe([event.venueName, event.venueAddress, event.city].filter(Boolean).join(" · "));
  if (place) for (const line of wrap(place, f.regular, 9, boxW, 2)) { page.drawText(line, { x: M, y: y - 9, size: 9, font: f.regular, color: MUTED }); y -= 13; }

  y -= 8;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8, color: LINE });
  y -= 14;

  // Asistente + datos del boleto (columna izquierda) y QR (derecha).
  const qrSize = 150;
  const colW = boxW - qrSize - 14;
  const top = y;
  page.drawText("ASISTENTE", { x: M, y: y - 8, size: 7.5, font: f.bold, color: MUTED });
  y -= 12;
  for (const line of wrap(pdfSafe(t.attendeeName) || "—", f.bold, 15, colW, 2)) {
    page.drawText(line, { x: M, y: y - 14, size: 15, font: f.bold, color: INK });
    y -= 19;
  }
  const field = (label: string, value: string, mono = false) => {
    y -= 6;
    page.drawText(label, { x: M, y: y - 8, size: 7.5, font: f.bold, color: MUTED });
    y -= 11;
    for (const line of wrap(pdfSafe(value), mono ? f.mono : f.regular, 10.5, colW, 2)) {
      page.drawText(line, { x: M, y: y - 10, size: 10.5, font: mono ? f.mono : f.regular, color: INK });
      y -= 14;
    }
  };
  field("CATEGORÍA", t.typeName);
  field("N.º DE BOLETO", t.ticketNumber ?? t.id.slice(0, 8).toUpperCase(), true);
  field("ESTADO", STATUS_LABEL[t.status] ?? t.status.toUpperCase());

  page.drawRectangle({ x: W - M - qrSize, y: top - qrSize, width: qrSize, height: qrSize, color: rgb(1, 1, 1), borderColor: LINE, borderWidth: 0.8 });
  page.drawImage(qr, { x: W - M - qrSize + 6, y: top - qrSize + 6, width: qrSize - 12, height: qrSize - 12 });
  y = Math.min(y, top - qrSize) - 16;

  // Indicaciones.
  const note = event.safetix
    ? "Este evento usa QR rotativo: escanea este código con tu celular para abrir tu boleto seguro y muéstralo en la entrada. Una impresión no permite el acceso."
    : "Boleto personal e intransferible fuera de la plataforma. Presenta este QR en la entrada; cada código se registra una sola vez.";
  for (const line of wrap(pdfSafe(note), f.regular, 8.5, boxW, 4)) {
    page.drawText(line, { x: M, y: y - 8, size: 8.5, font: f.regular, color: MUTED });
    y -= 12;
  }

  // Sin datos personales del comprador: el PDF se comparte con cada asistente.
  const footer = pdfSafe(`Orden ${b.order.id.slice(0, 8).toUpperCase()} · Verificable en la entrada con su QR`);
  page.drawText(footer, { x: M, y: M - 6, size: 7.5, font: f.regular, color: MUTED });
}

/** Genera un PDF con una página por boleto (en el orden dado). */
export async function renderTicketsPdf(b: OrderTicketsBundle, tickets: OrderTicket[] = b.tickets): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfSafe(`Boletos — ${b.event.title}`));
  doc.setAuthor(pdfSafe(b.brand.whiteLabel ? b.brand.name ?? "" : "ShaarPass"));
  doc.setCreator("ShaarPass");
  const fonts: Fonts = {
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    mono: await doc.embedFont(StandardFonts.Courier),
  };

  const c = await fetchCover(b.event.coverImage);
  let cover: PDFImage | null = null;
  if (c) { try { cover = c.kind === "jpg" ? await doc.embedJpg(c.bytes) : await doc.embedPng(c.bytes); } catch { cover = null; } }

  for (let i = 0; i < tickets.length; i++) {
    const t = tickets[i];
    const png = await QRCode.toBuffer(qrPayloadFor(t.qrToken, b.event.safetix), { width: 420, margin: 1, errorCorrectionLevel: "M" });
    const qr = await doc.embedPng(png);
    const page = doc.addPage([W, H]);
    drawTicketPage(page, fonts, b, t, b.tickets.indexOf(t) >= 0 ? b.tickets.indexOf(t) : i, b.tickets.length || tickets.length, cover, qr);
  }
  return doc.save();
}

/** Nombre de archivo seguro: "boletos-mi-evento.pdf". */
export function pdfFilename(prefix: string, title: string): string {
  const slug = title.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
  return `${prefix}${slug ? `-${slug}` : ""}.pdf`;
}
