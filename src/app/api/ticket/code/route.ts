import { NextResponse } from "next/server";
import { createPublicClient } from "@/lib/supabase/public";
import { createAdminClient } from "@/lib/supabase/admin";
import { attendeeDisplayName } from "@/lib/ticketing/attendees";
import { rateLimit, clientIp, retryAfterHeaders } from "@/lib/rateLimit";

export const runtime = "nodejs";

// Devuelve el código rotativo actual del boleto (payload = bearer.otp.counter).
export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("token");
  if (!token) return NextResponse.json({ error: "falta token" }, { status: 400 });

  const db = createPublicClient();
  // Límite generoso: la página /t hace polling cada 15s (~4/min/pestaña); esto frena fuerza bruta sin romper el uso legítimo.
  const rl = await rateLimit({ key: `tkt:code:${clientIp(req)}`, max: 120, windowSeconds: 60, db });
  if (!rl.ok) return NextResponse.json({ error: "Demasiadas solicitudes" }, { status: 429, headers: retryAfterHeaders(rl) });

  const { data } = await db.rpc("ticket_rotating_code", { p_token: token });
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return NextResponse.json({ error: "boleto no encontrado" }, { status: 404 });

  // Sin secreto/legacy → payload = el token estático.
  const payload = row.otp ? `${row.bearer}.${row.otp}.${row.counter}` : row.bearer;

  // Marca del organizador (white-label).
  const { data: bd } = await db.rpc("ticket_brand", { p_token: token });
  const brand = Array.isArray(bd) ? bd[0] : bd;

  // Diseño/datos del evento (imagen oficial + detalles).
  const { data: ed } = await db.rpc("ticket_event_info", { p_token: token });
  const ev = Array.isArray(ed) ? ed[0] : ed;

  // Titular del boleto (inscripción individual) y número de boleto. El token es la credencial.
  const { data: holder } = await createAdminClient()
    .from("tickets")
    .select("ticket_number, attendees(first_name, last_name)")
    .eq("qr_token", token)
    .maybeSingle();
  const att = holder?.attendees as unknown as { first_name: string | null; last_name: string | null } | null;

  return NextResponse.json({
    payload,
    attendeeName: attendeeDisplayName(att) || null,
    ticketNumber: (holder?.ticket_number as string | null) ?? null,
    refreshSeconds: 15,
    brand: brand ? { name: brand.name, logoUrl: brand.logo_url, whiteLabel: brand.white_label } : null,
    event: ev ? {
      title: ev.title, slug: ev.slug, startsAt: ev.starts_at, endsAt: ev.ends_at,
      timezone: ev.timezone, coverImage: ev.cover_image, typeName: ev.type_name,
    } : null,
  });
}
