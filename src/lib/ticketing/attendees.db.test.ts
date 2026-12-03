/**
 * Prueba la migración 0015 contra Postgres real (PGlite) usando la función
 * `confirm_order_paid` REAL (extraída del baseline, idéntica a producción —
 * mismo md5 de prosrc) para cubrir: una inscripción + boleto + QR por persona,
 * idempotencia ante confirmaciones duplicadas, pagos no confirmados sin boletos,
 * números de boleto únicos, corrección de nombres con permisos y bitácora, y
 * acceso independiente por QR (sin reutilización).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import { createPgWithMigrations, asUser } from "@/test/pgFixture";

const MIG = (f: string) => fileURLToPath(new URL(`../../../supabase/migrations/${f}`, import.meta.url));

/** Columnas/tablas que toca confirm_order_paid y que el fixture base no trae. */
const EXTRA_SCHEMA = /* sql */ `
alter table public.ticket_types
  add column is_seated boolean not null default false,
  add column quantity_total integer not null default 1000,
  add column quantity_sold integer not null default 0;
alter table public.orders
  add column promo_code_id uuid, add column paid_at timestamptz, add column stripe_payment_intent_id text,
  add column manage_token text;
alter table public.tickets add column seat_id uuid;
create table public.order_items (id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id) on delete cascade,
  ticket_type_id uuid not null, quantity integer not null check (quantity > 0), unit_price_cents integer not null default 0);
create table public.seats (id uuid primary key default gen_random_uuid(), ticket_type_id uuid, order_id uuid, status text);
create table public.event_seats (id uuid primary key default gen_random_uuid(), event_id uuid, zone_id uuid, venue_seat_id uuid, order_id uuid, status text);
create table public.event_zone_pricing (event_id uuid, zone_id uuid, ticket_type_id uuid);
create table public.services (id uuid primary key default gen_random_uuid(), sold integer not null default 0, inventory integer);
create table public.order_services (order_id uuid, service_id uuid, quantity integer);
create table public.ticket_holds (id uuid primary key default gen_random_uuid(), order_id uuid);
create table public.promo_codes (id uuid primary key default gen_random_uuid(), times_redeemed integer not null default 0);
create table public.event_days (id uuid primary key default gen_random_uuid(), event_id uuid not null);
-- Igual que producción: UNIQUE (ticket_id, event_day_id) = un ingreso por boleto y día.
create table public.ticket_checkins (id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  event_day_id uuid not null references public.event_days(id) on delete cascade,
  event_id uuid not null, checked_in_by uuid, gate text, at timestamptz not null default now(),
  unique (ticket_id, event_day_id));
`;

const U = { owner: "c0000000-0000-4000-8000-000000000001", scanner: "c0000000-0000-4000-8000-000000000002", outsider: "c0000000-0000-4000-8000-000000000003" };

let db: PGlite;
let org: string, ev: string, general: string, vip: string;

async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0];
}

/** Orden pendiente con items y asistentes (lo que hace /api/checkout antes del pago). */
async function pendingOrder(items: { type: string; people: [string, string][] }[]) {
  const o = await one<{ id: string }>(
    `insert into orders (event_id, org_id, buyer_email, buyer_name, status, manage_token)
     values ($1,$2,'comprador@x.mx','Comprador Responsable','pending', encode(extensions.gen_random_bytes(24),'hex')) returning id`,
    [ev, org]);
  let pos = 0;
  for (const it of items) {
    await db.query(`insert into order_items (order_id, ticket_type_id, quantity) values ($1,$2,$3)`, [o.id, it.type, it.people.length]);
    for (const [first, last] of it.people) {
      pos += 1;
      await db.query(`insert into attendees (order_id, ticket_type_id, position, first_name, last_name) values ($1,$2,$3,$4,$5)`,
        [o.id, it.type, pos, first, last]);
    }
  }
  return o.id;
}
const confirm = (id: string) => db.query(`select public.confirm_order_paid($1, 'pi_test')`, [id]);
const ticketsOf = (id: string) => db.query<{ id: string; qr_token: string; ticket_number: string; ticket_type_id: string; first_name: string | null; last_name: string | null }>(
  `select t.id, t.qr_token, t.ticket_number, t.ticket_type_id, a.first_name, a.last_name
   from tickets t left join attendees a on a.id = t.attendee_id where t.order_id = $1 order by a.position`, [id]).then((r) => r.rows);
const people = (n: number, prefix = "Persona"): [string, string][] => Array.from({ length: n }, (_, i) => [`${prefix} ${i + 1}`, `Apellido ${i + 1}`]);

beforeAll(async () => {
  db = await createPgWithMigrations([]);
  await db.exec(EXTRA_SCHEMA);
  // Función real de producción.
  const base = readFileSync(MIG("0000_baseline.sql"), "utf8");
  const fn = base.match(/CREATE FUNCTION public\.confirm_order_paid\([\s\S]*?\$\$;/);
  if (!fn) throw new Error("confirm_order_paid no encontrada en el baseline");
  await db.exec(fn[0]);

  org = (await one<{ id: string }>(`insert into organizations (slug, name) values ('org','Org') returning id`)).id;
  ev = (await one<{ id: string }>(`insert into events (org_id, slug, title) values ($1,'escuela','Escuela') returning id`, [org])).id;
  general = (await one<{ id: string }>(`insert into ticket_types (event_id, name) values ($1,'General') returning id`, [ev])).id;
  vip = (await one<{ id: string }>(`insert into ticket_types (event_id, name) values ($1,'VIP') returning id`, [ev])).id;

  // Datos "antiguos" (antes de 0015): orden pagada con boletos sin asistente ni número.
  const legacy = await one<{ id: string }>(`insert into orders (event_id, org_id, buyer_email, status) values ($1,$2,'viejo@x.mx','paid') returning id`, [ev, org]);
  await db.query(`insert into tickets (order_id, ticket_type_id, event_id) values ($1,$2,$3),($1,$2,$3)`, [legacy.id, general, ev]);

  await db.exec(readFileSync(MIG("0015_individual_attendees.sql"), "utf8"));
  await db.query(`insert into org_members values ($1,$2,'owner'),($1,$3,'scanner')`, [org, U.owner, U.scanner]);
});

describe("compatibilidad con inscripciones anteriores", () => {
  it("rellena número de boleto y enlace de compra sin tocar los boletos existentes", async () => {
    const r = await db.query<{ ticket_number: string; attendee_id: string | null; manage_token: string | null }>(
      `select t.ticket_number, t.attendee_id, o.manage_token from tickets t join orders o on o.id = t.order_id where o.buyer_email = 'viejo@x.mx'`);
    expect(r.rows).toHaveLength(2);
    for (const row of r.rows) {
      expect(row.ticket_number).toMatch(/^SP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
      expect(row.attendee_id).toBeNull();
      expect(row.manage_token).toMatch(/^[0-9a-f]{48}$/);
    }
    expect(r.rows[0].ticket_number).not.toBe(r.rows[1].ticket_number);
  });
});

describe("una compra = N inscripciones individuales", () => {
  for (const n of [1, 5, 10]) {
    it(`compra de ${n} boleto(s) → ${n} inscripciones, ${n} boletos y ${n} QR distintos`, async () => {
      const id = await pendingOrder([{ type: general, people: people(n, `N${n}`) }]);
      await confirm(id);
      const tks = await ticketsOf(id);
      expect(tks).toHaveLength(n);
      expect(new Set(tks.map((t) => t.qr_token)).size).toBe(n);
      expect(new Set(tks.map((t) => t.ticket_number)).size).toBe(n);
      expect(tks.map((t) => `${t.first_name} ${t.last_name}`)).toEqual(people(n, `N${n}`).map(([f, l]) => `${f} ${l}`));
    });
  }

  it("respeta el tipo de boleto de cada asistente en compras mixtas", async () => {
    const id = await pendingOrder([
      { type: general, people: [["Juan", "Pérez"], ["María", "López"]] },
      { type: vip, people: [["Carlos", "García"]] },
    ]);
    await confirm(id);
    const tks = await ticketsOf(id);
    const byName = Object.fromEntries(tks.map((t) => [`${t.first_name} ${t.last_name}`, t.ticket_type_id]));
    expect(byName).toEqual({ "Juan Pérez": general, "María López": general, "Carlos García": vip });
  });

  it("confirmación duplicada (webhook repetido) no duplica boletos ni inscripciones", async () => {
    const id = await pendingOrder([{ type: general, people: people(3, "Dup") }]);
    await confirm(id);
    await confirm(id);
    await db.query(`update orders set status = 'paid' where id = $1`, [id]); // re-update tampoco re-vincula
    const tks = await ticketsOf(id);
    expect(tks).toHaveLength(3);
    const att = await one<{ c: number }>(`select count(*)::int c from attendees where order_id = $1`, [id]);
    expect(att.c).toBe(3);
  });

  it("pago rechazado / pendiente → cero boletos emitidos", async () => {
    const id = await pendingOrder([{ type: general, people: people(2, "Rech") }]);
    await db.query(`update orders set status = 'failed' where id = $1`, [id]);
    expect(await ticketsOf(id)).toHaveLength(0);
    const pend = await pendingOrder([{ type: general, people: people(2, "Pend") }]);
    expect(await ticketsOf(pend)).toHaveLength(0);
  });

  it("no permite el mismo lugar de asistente dos veces en una orden", async () => {
    const id = await pendingOrder([{ type: general, people: [["A", "B"]] }]);
    await expect(db.query(`insert into attendees (order_id, ticket_type_id, position, first_name, last_name) values ($1,$2,1,'X','Y')`, [id, general]))
      .rejects.toThrow(/duplicate key|unique/i);
  });
});

describe("corrección de nombres (panel administrativo)", () => {
  it("owner corrige el nombre y queda en bitácora con el valor anterior", async () => {
    const id = await pendingOrder([{ type: general, people: [["Jaun", "Perez"]] }]);
    await confirm(id);
    const [t] = await ticketsOf(id);
    await asUser(db, U.owner, () => db.query(`select public.rename_ticket_attendee($1,'Juan','Pérez')`, [t.id]));
    const [after] = await ticketsOf(id);
    expect(`${after.first_name} ${after.last_name}`).toBe("Juan Pérez");
    const log = await one<{ action: string; before: { first_name: string }; after: { first_name: string }; actor_id: string }>(
      `select action, before, after, actor_id from ticket_audit_log where ticket_id = $1`, [t.id]);
    expect(log).toMatchObject({ action: "rename_attendee", before: { first_name: "Jaun" }, after: { first_name: "Juan" }, actor_id: U.owner });
  });

  it("asigna nombre a un boleto antiguo sin asistente", async () => {
    const legacy = await one<{ id: string }>(`select t.id from tickets t join orders o on o.id = t.order_id where o.buyer_email = 'viejo@x.mx' limit 1`);
    await asUser(db, U.owner, () => db.query(`select public.rename_ticket_attendee($1,'Ana','Ruiz')`, [legacy.id]));
    const r = await one<{ n: string }>(`select a.first_name || ' ' || a.last_name n from tickets t join attendees a on a.id = t.attendee_id where t.id = $1`, [legacy.id]);
    expect(r.n).toBe("Ana Ruiz");
  });

  it("rechaza apellido vacío, scanner y usuarios ajenos", async () => {
    const id = await pendingOrder([{ type: general, people: [["Leo", "Paz"]] }]);
    await confirm(id);
    const [t] = await ticketsOf(id);
    await expect(asUser(db, U.owner, () => db.query(`select public.rename_ticket_attendee($1,'Leo','   ')`, [t.id]))).rejects.toThrow(/obligatorios/);
    await expect(asUser(db, U.scanner, () => db.query(`select public.rename_ticket_attendee($1,'Leo','Paz')`, [t.id]))).rejects.toThrow(/No autorizado/);
    await expect(asUser(db, U.outsider, () => db.query(`select public.rename_ticket_attendee($1,'Leo','Paz')`, [t.id]))).rejects.toThrow(/No autorizado/);
  });

  it("la bitácora solo es legible por owner/admin/staff del organizador", async () => {
    const own = await asUser(db, U.owner, () => db.query(`select id from ticket_audit_log`));
    const scan = await asUser(db, U.scanner, () => db.query(`select id from ticket_audit_log`));
    const anon = await asUser(db, null, () => db.query(`select id from ticket_audit_log`).catch(() => ({ rows: [] })));
    expect(own.rows.length).toBeGreaterThan(0);
    expect(scan.rows).toHaveLength(0);
    expect(anon.rows).toHaveLength(0);
  });

  it("anon/authenticated no pueden vincular asistentes directamente", async () => {
    await expect(asUser(db, U.owner, () => db.query(`select public.link_order_attendees(gen_random_uuid())`))).rejects.toThrow(/permission denied/);
  });
});

describe("check-in independiente por QR", () => {
  it("cada boleto entra por separado y un QR usado no entra dos veces el mismo día", async () => {
    const id = await pendingOrder([{ type: general, people: people(5, "Acc") }]);
    await confirm(id);
    const tks = await ticketsOf(id);
    const day = await one<{ id: string }>(`insert into event_days (event_id) values ($1) returning id`, [ev]);
    const scan = (tid: string) => db.query(`insert into ticket_checkins (ticket_id, event_day_id, event_id) values ($1,$2,$3)`, [tid, day.id, ev]);

    await scan(tks[2].id); // entra la persona 3, sola
    await expect(scan(tks[2].id)).rejects.toThrow(/duplicate key|unique/i); // reutilización bloqueada
    const c1 = await one<{ c: number }>(`select count(*)::int c from ticket_checkins where ticket_id = any($1)`, [tks.map((t) => t.id)]);
    expect(c1.c).toBe(1); // los otros 4 siguen sin usar
    await scan(tks[0].id); // otra persona entra más tarde
    const c2 = await one<{ c: number }>(`select count(*)::int c from ticket_checkins where ticket_id = any($1)`, [tks.map((t) => t.id)]);
    expect(c2.c).toBe(2);
  });

  it("escaneos concurrentes del mismo QR: solo uno gana", async () => {
    const id = await pendingOrder([{ type: general, people: [["Con", "Currente"]] }]);
    await confirm(id);
    const [t] = await ticketsOf(id);
    const day = await one<{ id: string }>(`insert into event_days (event_id) values ($1) returning id`, [ev]);
    const results = await Promise.allSettled([1, 2, 3].map(() =>
      db.query(`insert into ticket_checkins (ticket_id, event_day_id, event_id) values ($1,$2,$3)`, [t.id, day.id, ev])));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});
