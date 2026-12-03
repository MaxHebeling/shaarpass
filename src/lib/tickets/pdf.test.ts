import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import { pdfSafe, qrPayloadFor, renderTicketsPdf, pdfFilename } from "./pdf";
import type { OrderTicketsBundle } from "./orderTickets";

function bundle(n: number, safetix = false): OrderTicketsBundle {
  return {
    order: { id: "44444444-4444-4444-8444-444444444444", status: "paid", buyerEmail: "c@x.mx", buyerName: "Comprador Responsable", manageToken: "tok", totalCents: 1000, currency: "mxn", paidAt: null, eventId: "e", buyerCountry: null },
    event: { title: "Escuela de Sabiduría Financiera — Cumbre de Empresarios 2026", slug: "escuela", coverImage: null, startsAt: "2026-12-12T01:00:00Z", endsAt: null, timezone: "America/Monterrey", safetix, venueName: "Callejón Toribeño #1000", venueAddress: "Col. Agua Fría, Apodaca NL", city: "Apodaca" },
    brand: { name: "Fuente de Vida", logoUrl: null, whiteLabel: false },
    tickets: Array.from({ length: n }, (_, i) => ({
      id: `t${i}-0000-0000`, qrToken: `qr_token_${i}_abcdef`, ticketNumber: `SP-0000-0000-000${i}`, typeName: "General",
      status: "valid", attendeeName: ["Juan Pérez", "María López", "Carlos García", "Ñoño Muñoz", "Zoë Ångström"][i % 5], checkedInAt: null,
    })),
  };
}

describe("pdfSafe", () => {
  it("conserva acentos y ñ; elimina emojis y caracteres fuera de WinAnsi", () => {
    expect(pdfSafe("José Ñúñez — “VIP” 🎟️")).toBe("José Ñúñez — “VIP”");
    expect(pdfSafe("Łukasz Ōtani")).toBe("Lukasz Otani");
    expect(pdfSafe(null)).toBe("");
  });
});

describe("qrPayloadFor", () => {
  it("QR estático = token; SafeTix = enlace al boleto seguro", () => {
    expect(qrPayloadFor("abc123token", false)).toBe("abc123token");
    expect(qrPayloadFor("abc123token", true)).toMatch(/\/t\/abc123token$/);
  });
});

describe("renderTicketsPdf", () => {
  it("una página por asistente (descarga grupal de 5 boletos)", async () => {
    const bytes = await renderTicketsPdf(bundle(5));
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(5);
    expect(doc.getTitle()).toContain("Escuela de Sabiduría");
  });

  it("descarga individual: solo la página de ese boleto", async () => {
    const b = bundle(3, true);
    const doc = await PDFDocument.load(await renderTicketsPdf(b, [b.tickets[1]]));
    expect(doc.getPageCount()).toBe(1);
  });

  it("es determinista respecto a los tokens: no inventa QR nuevos", async () => {
    const b = bundle(2);
    const before = b.tickets.map((t) => t.qrToken);
    await renderTicketsPdf(b);
    expect(b.tickets.map((t) => t.qrToken)).toEqual(before);
  });
});

describe("pdfFilename", () => {
  it("genera un nombre de archivo seguro", () => {
    expect(pdfFilename("boletos", "Escuela de Sabiduría: 2026!")).toBe("boletos-escuela-de-sabiduria-2026.pdf");
  });
});
