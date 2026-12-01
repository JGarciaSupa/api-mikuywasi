/**
 * SOLO QAS. Deja un tenant "en cero de movimientos" conservando toda su configuración.
 *
 * Borra: pedidos (cuentas, ítems, extras, cobros, comandas, eliminados), comprobantes y
 * cortesías, autorizaciones, turnos y movimientos de caja, descargas por venta, compras,
 * requerimientos, traslados, salidas, porcionamientos, ajustes, kardex, stock (queda en 0),
 * lotes, mermas y la auditoría. Las mesas vuelven a "disponible".
 *
 * Conserva: marcas, sucursales, usuarios y permisos, canales, salones y mesas, categorías,
 * productos (y su stock manual), extras, recetas, insumos, almacenes y áreas, proveedores,
 * clientes, métodos de pago, cajas, terminales y SERIES (los correlativos siguen desde el
 * último número: el facturador de pruebas ya recibió esos números), motivos, impresoras,
 * tipo de cambio y configuración.
 *
 * Uso (terminal del contenedor api-qas en Dokploy):
 *   bun run src/scripts/reset-tenant-movements.ts <slug>                          → vista previa, no borra nada
 *   bun run src/scripts/reset-tenant-movements.ts <slug> --apply --confirm=<slug> → borra
 *
 * Seguridad: solo corre con PRD_SYNC_ENABLED=true (marca de QAS), nunca contra el servidor de
 * BD de PRD, y en una sola transacción (si algo falla, no se borra nada). No usa CASCADE: si
 * una tabla que se conserva apunta a una que se vacía, se detiene y la nombra.
 */

import 'dotenv/config';
import { Client } from 'pg';
import { eq } from 'drizzle-orm';
import { masterDb } from '../db';
import { tenants } from '../db/master/schema';

const MOVEMENT_TABLES = [
  // Pedidos
  'orders', 'order_splits', 'order_items', 'order_item_extras', 'order_payments',
  'order_station_confirmations', 'orders_items_deleted', 'order_transfers', 'order_item_properties',
  // Facturación
  'billing_documents', 'billing_document_lines', 'void_authorizations',
  // Caja
  'cash_sessions', 'cash_session_participants', 'cash_movements', 'cash_close_authorizations', 'cash_session_sequences',
  // Almacén
  'sales_discharge', 'sales_discharge_lines',
  'purchase_documents', 'purchase_document_lines', 'purchase_price_history', 'batches',
  'requisitions', 'requisition_lines', 'stock_transfers', 'stock_transfer_lines',
  'stock_exits', 'stock_exit_lines', 'portionings', 'portioning_lines',
  'inventory_adjustments', 'adjustment_lines', 'main_ledger', 'area_ledger', 'stock_snapshot', 'waste_log',
  // Auditoría
  'audit_log',
];

const args = process.argv.slice(2);
const slug = args.find((a) => !a.startsWith('--'));
const apply = args.includes('--apply');
const confirm = args.find((a) => a.startsWith('--confirm='))?.split('=')[1];

function fail(msg: string): never {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

async function main() {
  if (!slug) fail('Uso: bun run src/scripts/reset-tenant-movements.ts <slug> [--apply --confirm=<slug>]');
  if (process.env.PRD_SYNC_ENABLED !== 'true') fail('Este script solo corre en QAS (PRD_SYNC_ENABLED=true).');
  if (apply && confirm !== slug) fail(`Para borrar agrega --confirm=${slug}`);

  const tenant = await masterDb.query.tenants.findFirst({ where: eq(tenants.slug, slug), with: { server: true } });
  if (!tenant?.server) fail(`Tenant "${slug}" no encontrado o sin servidor`);
  const { server } = tenant;
  const dbHost = process.env.DB_HOST_OVERRIDE || server.dbHost;

  const prdHost = process.env.PRD_SYNC_DB_HOST;
  if (prdHost && prdHost === dbHost && Number(process.env.PRD_SYNC_DB_PORT || 5432) === server.dbPort) {
    fail('La BD de este tenant está en el servidor de PRD. No se borra nada.');
  }

  const client = new Client({
    host: dbHost, port: server.dbPort, user: server.dbUser, password: server.dbPassword, database: tenant.dbName,
  });
  await client.connect();
  try {
    const existing = new Set(
      (await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      )).rows.map((r) => r.table_name),
    );
    const tables = MOVEMENT_TABLES.filter((t) => existing.has(t));

    // Tablas que se conservan pero apuntan por FK a una que se vacía: no se toca nada
    const blocking = (await client.query<{ src: string; dst: string; con: string }>(
      `SELECT c.conrelid::regclass::text AS src, c.confrelid::regclass::text AS dst, c.conname AS con
       FROM pg_constraint c
       WHERE c.contype = 'f' AND c.confrelid::regclass::text = ANY($1) AND NOT (c.conrelid::regclass::text = ANY($1))`,
      [tables],
    )).rows;
    if (blocking.length) {
      fail(`Hay tablas que se conservan y dependen de las que se vacían:\n${blocking.map((b) => `   ${b.src} → ${b.dst} (${b.con})`).join('\n')}`);
    }

    console.log(`\nTenant: ${tenant.name} (${slug}) · BD ${tenant.dbName}\n`);
    let total = 0;
    for (const t of tables) {
      const n = Number((await client.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n);
      total += n;
      if (n > 0) console.log(`  ${t.padEnd(32)} ${n}`);
    }
    const busyTables = Number((await client.query(
      `SELECT count(*)::int AS n FROM restaurant_tables WHERE status_code <> 'available'`,
    )).rows[0].n);
    console.log(`\n  Total de registros a borrar: ${total}`);
    console.log(`  Mesas que vuelven a "disponible": ${busyTables}`);

    if (!apply) {
      console.log(`\nVista previa: no se borró nada. Para aplicar:\n  bun run src/scripts/reset-tenant-movements.ts ${slug} --apply --confirm=${slug}\n`);
      return;
    }

    await client.query('BEGIN');
    try {
      await client.query(`TRUNCATE ${tables.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY`);
      await client.query(
        `UPDATE restaurant_tables SET status_code = 'available', status_updated_at = now(), current_reservation_note = NULL
         WHERE status_code <> 'available' OR current_reservation_note IS NOT NULL`,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
    console.log(`\n✅ Movimientos borrados (${total} registros). La configuración y los correlativos de las series se conservaron.\n`);
  } finally {
    await client.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('❌ Error: no se borró nada.', error instanceof Error ? error.message : error);
    process.exit(1);
  });
