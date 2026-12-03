import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { eventAccess } from "@/lib/tickets/adminAccess";
import { attendeeDisplayName } from "@/lib/ticketing/attendees";

export const runtime = "nodejs";

export interface AdminTicketRow {
  id: string;
  ticketNumber: string | null;
  attendeeName: string;
  hasAttendee: boolean;
  typeName: string;
  status: string;            // valid | checked_in | void | refunded
  checkedInAt: string | null;
  orderId: string;
  orderRef: string;          // número de orden corto
  buyerName: string | null;
  buyerEmail: string | null;
  paymentStatus: string;     // estado de la orden
  paymentMethod: string | null;
  registeredAt: string;      // fecha/hora de inscripción (emisión del boleto)
}

type Row = {
  id: string; ticket_number: string | null; status: string; checked_in_at: string | null; created_at: string; order_id: string;
  ticket_types: { name: string } | null;
  attendees: { first_name: string | null; last_name: string | null } | null;
  orders: { buyer_name: string | null; buyer_email: string | null; status: string; payment_method: string | null } | null;
};

/** Un registro por asistente (boleto), aunque pertenezca a una compra grupal. Solo miembros del org. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await eventAccess(id);
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status });

  const { data } = await createAdminClient()
    .from("tickets")
    .select("id, ticket_number, status, checked_in_at, created_at, order_id, ticket_types(name), attendees(first_name, last_name), orders(buyer_name, buyer_email, status, payment_method)")
    .eq("event_id", id)
    .order("created_at", { ascending: false })
    .limit(10000);

  const rows: AdminTicketRow[] = ((data ?? []) as unknown as Row[]).map((t) => {
    const name = attendeeDisplayName(t.attendees);
    return {
      id: t.id,
      ticketNumber: t.ticket_number,
      attendeeName: name || t.orders?.buyer_name || "",
      hasAttendee: !!name,
      typeName: t.ticket_types?.name ?? "Boleto",
      status: t.status,
      checkedInAt: t.checked_in_at,
      orderId: t.order_id,
      orderRef: t.order_id.slice(0, 8).toUpperCase(),
      buyerName: t.orders?.buyer_name ?? null,
      buyerEmail: t.orders?.buyer_email ?? null,
      paymentStatus: t.orders?.status ?? "—",
      paymentMethod: t.orders?.payment_method ?? null,
      registeredAt: t.created_at,
    };
  });
  return NextResponse.json({ canEdit: access.canEdit, rows }, { headers: { "cache-control": "no-store" } });
}
