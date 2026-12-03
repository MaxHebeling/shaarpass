import { describe, it, expect } from "vitest";
import { normalizePersonName, validateAttendees, attendeeSlots, attendeeDisplayName } from "./attendees";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("normalizePersonName", () => {
  it("recorta y colapsa espacios", () => {
    expect(normalizePersonName("  María   José ")).toBe("María José");
  });
});

describe("attendeeSlots", () => {
  it("genera un lugar por boleto, numerado en orden", () => {
    const slots = attendeeSlots([{ ticketTypeId: A, quantity: 2, name: "General" }, { ticketTypeId: B, quantity: 1, name: "VIP" }]);
    expect(slots).toEqual([
      { index: 1, ticketTypeId: A, typeName: "General" },
      { index: 2, ticketTypeId: A, typeName: "General" },
      { index: 3, ticketTypeId: B, typeName: "VIP" },
    ]);
  });
});

describe("validateAttendees", () => {
  const items = [{ ticketTypeId: A, quantity: 2 }, { ticketTypeId: B, quantity: 1 }];
  const ok = [
    { ticketTypeId: A, firstName: "Juan", lastName: "Pérez" },
    { ticketTypeId: A, firstName: " María ", lastName: "López  Ruiz" },
    { ticketTypeId: B, firstName: "Carlos", lastName: "García" },
  ];

  it("acepta un asistente completo por boleto y asigna posiciones", () => {
    const r = validateAttendees(items, ok);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.clean).toEqual([
        { ticketTypeId: A, firstName: "Juan", lastName: "Pérez", position: 1 },
        { ticketTypeId: A, firstName: "María", lastName: "López Ruiz", position: 2 },
        { ticketTypeId: B, firstName: "Carlos", lastName: "García", position: 3 },
      ]);
    }
  });

  it("sin asistentes → rechaza", () => {
    expect(validateAttendees(items, undefined).ok).toBe(false);
    expect(validateAttendees(items, []).ok).toBe(false);
  });

  it("asistente sin apellido → rechaza indicando el boleto", () => {
    const r = validateAttendees(items, [ok[0], { ...ok[1], lastName: "   " }, ok[2]]);
    expect(r).toEqual({ ok: false, error: "Boleto 2: falta el apellido del asistente" });
  });

  it("asistente sin nombre → rechaza", () => {
    const r = validateAttendees(items, [{ ...ok[0], firstName: "" }, ok[1], ok[2]]);
    expect(r).toEqual({ ok: false, error: "Boleto 1: falta el nombre del asistente" });
  });

  it("menos o más asistentes que boletos → rechaza", () => {
    expect(validateAttendees(items, ok.slice(0, 2)).ok).toBe(false);
    expect(validateAttendees(items, [...ok, ok[2]]).ok).toBe(false);
  });

  it("asistentes asignados al tipo equivocado → rechaza", () => {
    const r = validateAttendees(items, [ok[0], { ...ok[1], ticketTypeId: B }, ok[2]]);
    expect(r.ok).toBe(false);
  });

  it("nombres demasiado largos, sin letras o con caracteres de marcado → rechaza", () => {
    expect(validateAttendees(items, [{ ...ok[0], firstName: "x".repeat(61) }, ok[1], ok[2]]).ok).toBe(false);
    expect(validateAttendees(items, [{ ...ok[0], lastName: "1234" }, ok[1], ok[2]]).ok).toBe(false);
    expect(validateAttendees(items, [{ ...ok[0], firstName: "<script>" }, ok[1], ok[2]]).ok).toBe(false);
  });

  it("acepta apóstrofes, guiones y acentos", () => {
    const r = validateAttendees([{ ticketTypeId: A, quantity: 1 }], [{ ticketTypeId: A, firstName: "Ñandú-José", lastName: "O'Connor D'Ávila" }]);
    expect(r.ok).toBe(true);
  });
});

describe("attendeeDisplayName", () => {
  it("une nombre y apellido; cae al respaldo si no hay datos", () => {
    expect(attendeeDisplayName({ first_name: "Juan", last_name: "Pérez" })).toBe("Juan Pérez");
    expect(attendeeDisplayName({ first_name: "Pastor Juan Pérez", last_name: null })).toBe("Pastor Juan Pérez");
    expect(attendeeDisplayName(null, "Comprador")).toBe("Comprador");
    expect(attendeeDisplayName(null)).toBe("");
  });
});
