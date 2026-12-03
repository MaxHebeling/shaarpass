/**
 * Inscripciones individuales: cada boleto de una compra pertenece a una persona
 * identificada por nombre(s) y apellido(s). Lógica pura, compartida por el
 * formulario del checkout (cliente) y por /api/checkout (servidor, autoritativo).
 */

export const MAX_NAME_LENGTH = 60;

export interface AttendeeInput {
  ticketTypeId: string;
  firstName: string;
  lastName: string;
}

export interface CleanAttendee extends AttendeeInput {
  /** Lugar dentro de la orden: Boleto 1, 2, 3… */
  position: number;
}

export interface AttendeeSlot {
  index: number;
  ticketTypeId: string;
  typeName: string;
}

/** Recorta y colapsa espacios repetidos. */
export function normalizePersonName(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

// Debe contener al menos una letra; sin caracteres de control ni de marcado.
const HAS_LETTER = /\p{L}/u;
const FORBIDDEN = /[\p{Cc}<>{}[\]\\/|@#$%^*=+~`"]/u;

function nameProblem(value: string): "empty" | "long" | "invalid" | null {
  if (!value) return "empty";
  if (value.length > MAX_NAME_LENGTH) return "long";
  if (!HAS_LETTER.test(value) || FORBIDDEN.test(value)) return "invalid";
  return null;
}

/** Un lugar de asistente por boleto, en el orden del carrito. */
export function attendeeSlots(items: { ticketTypeId: string; quantity: number; name: string }[]): AttendeeSlot[] {
  const slots: AttendeeSlot[] = [];
  for (const it of items) {
    for (let i = 0; i < it.quantity; i++) slots.push({ index: slots.length + 1, ticketTypeId: it.ticketTypeId, typeName: it.name });
  }
  return slots;
}

export type ValidateAttendeesResult = { ok: true; clean: CleanAttendee[] } | { ok: false; error: string };

/**
 * Exige exactamente un asistente completo por boleto, con el tipo de boleto
 * correcto. Devuelve los nombres normalizados y su posición en la orden.
 */
export function validateAttendees(
  items: { ticketTypeId: string; quantity: number }[],
  attendees: AttendeeInput[] | undefined | null,
): ValidateAttendeesResult {
  const total = items.reduce((s, it) => s + it.quantity, 0);
  if (!attendees?.length) return { ok: false, error: "Registra el nombre y apellido de cada asistente." };
  if (attendees.length !== total) {
    return { ok: false, error: `Se esperaban ${total} asistentes (uno por boleto) y llegaron ${attendees.length}.` };
  }

  const expected = new Map<string, number>();
  for (const it of items) expected.set(it.ticketTypeId, (expected.get(it.ticketTypeId) ?? 0) + it.quantity);
  const got = new Map<string, number>();
  for (const a of attendees) got.set(a.ticketTypeId, (got.get(a.ticketTypeId) ?? 0) + 1);
  if (expected.size !== got.size || [...expected].some(([id, n]) => got.get(id) !== n)) {
    return { ok: false, error: "Los asistentes no coinciden con los boletos seleccionados. Actualiza la página e intenta de nuevo." };
  }

  const clean: CleanAttendee[] = [];
  for (let i = 0; i < attendees.length; i++) {
    const a = attendees[i];
    const firstName = normalizePersonName(a.firstName);
    const lastName = normalizePersonName(a.lastName);
    const n = i + 1;
    const pf = nameProblem(firstName);
    if (pf === "empty") return { ok: false, error: `Boleto ${n}: falta el nombre del asistente` };
    if (pf) return { ok: false, error: `Boleto ${n}: el nombre no es válido` };
    const pl = nameProblem(lastName);
    if (pl === "empty") return { ok: false, error: `Boleto ${n}: falta el apellido del asistente` };
    if (pl) return { ok: false, error: `Boleto ${n}: el apellido no es válido` };
    clean.push({ ticketTypeId: a.ticketTypeId, firstName, lastName, position: n });
  }
  return { ok: true, clean };
}

/** Problema de un campo para mostrar en el formulario (null = válido). */
export function nameFieldError(value: string): string | null {
  const p = nameProblem(normalizePersonName(value));
  if (p === "empty") return "Obligatorio";
  if (p === "long") return `Máximo ${MAX_NAME_LENGTH} caracteres`;
  if (p === "invalid") return "Usa solo letras";
  return null;
}

/** "Nombre Apellido" del asistente; si no hay, el respaldo (p. ej. el comprador). */
export function attendeeDisplayName(
  a: { first_name: string | null; last_name: string | null } | null | undefined,
  fallback = "",
): string {
  const name = [a?.first_name, a?.last_name].map((s) => normalizePersonName(s)).filter(Boolean).join(" ");
  return name || fallback;
}
