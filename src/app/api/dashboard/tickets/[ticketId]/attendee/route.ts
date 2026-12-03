import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { ticketAccess } from "@/lib/tickets/adminAccess";
import { validateAttendees } from "@/lib/ticketing/attendees";

export const runtime = "nodejs";

const Body = z.object({ firstName: z.string().max(200), lastName: z.string().max(200) });

/** Corrige el nombre del asistente de UN boleto (owner/admin/staff). Queda en bitácora. */
export async function PATCH(req: Request, { params }: { params: Promise<{ ticketId: string }> }) {
  const { ticketId } = await params;
  if (!z.string().uuid().safeParse(ticketId).success) return NextResponse.json({ error: "Boleto inválido" }, { status: 400 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Datos inválidos" }, { status: 400 });

  const access = await ticketAccess(ticketId);
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });
  if (!access.canEdit) return NextResponse.json({ error: "Tu rol no permite corregir nombres" }, { status: 403 });

  // Mismas reglas que el checkout (nombre y apellido obligatorios, solo letras).
  const check = validateAttendees([{ ticketTypeId: ticketId, quantity: 1 }], [{ ticketTypeId: ticketId, ...parsed.data }]);
  if (!check.ok) return NextResponse.json({ error: check.error.replace(/^Boleto 1: /, "") }, { status: 400 });
  const { firstName, lastName } = check.clean[0];

  // La RPC vuelve a verificar la membresía con auth.uid() y escribe la bitácora.
  const sb = await createClient();
  const { error } = await sb.rpc("rename_ticket_attendee", { p_ticket: ticketId, p_first_name: firstName, p_last_name: lastName });
  if (error) {
    const forbidden = (error as { code?: string }).code === "42501";
    return NextResponse.json({ error: forbidden ? "No autorizado" : "No se pudo guardar el nombre" }, { status: forbidden ? 403 : 400 });
  }
  return NextResponse.json({ ok: true, attendeeName: `${firstName} ${lastName}` });
}
