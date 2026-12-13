import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activaciones por caja para Bloque 2A (Parte 2 — Modo Caja Rápida & Seguridad POS):
// - ENABLE_QUICK_CASH_POS (default false): habilita el modo Caja Rápida 360° (Cobrar y Comandar en 1 paso) en esta caja.
// - PASSWORD_REPRINT_COMPROBANTE (default false): exige PIN/contraseña de supervisor para reimprimir comprobantes de venta.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'ENABLE_QUICK_CASH_POS',
      name: 'Habilitar Modo Caja Rápida (Fast POS)',
      description: 'Permite operar esta caja en modo mostrador rápido: cobrar, emitir comprobante y comandar en 1 solo paso sin elegir mesa ni mozo.',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: false,
      order: 5,
      isActive: true,
    },
    {
      code: 'PASSWORD_REPRINT_COMPROBANTE',
      name: 'Solicitar clave/PIN de supervisor para reimprimir comprobantes',
      description: 'Exige autorización de supervisor (PIN táctil o contraseña) al reimprimir Boletas, Facturas o Tickets ya emitidos.',
      module: 'seguridad',
      category: 'Seguridad',
      defaultEnabled: false,
      order: 15,
      isActive: true,
    },
  ];

  await masterDb.execute(
    sql`SELECT setval(pg_get_serial_sequence('activations', 'id'), COALESCE((SELECT MAX(id) FROM activations), 0) + 1, false)`
  );

  for (const data of items) {
    await masterDb
      .insert(activations)
      .values(data)
      .onConflictDoUpdate({
        target: activations.code,
        set: {
          name: data.name,
          description: data.description,
          module: data.module,
          category: data.category,
          order: data.order,
        },
      });
    log(`Activación ${data.code} registrada`);
  }
}
