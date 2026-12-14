import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activaciones por caja para Bloque 2B (Delivery Pro):
// - ENABLE_DELIVERY_PRO (default false): habilita el módulo de Delivery Pro (zonas, despacho, liquidación de motorizados y pedidos programados).
// - DELIVERY_REQUIRE_ZONE (default false): exige seleccionar zona de delivery al tomar pedidos de delivery propio en POS.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'ENABLE_DELIVERY_PRO',
      name: 'Habilitar módulo Delivery Pro',
      description: 'Habilita zonas y tarifas de delivery, tablero de despacho y liquidación de motorizados, y agenda de pedidos programados.',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: false,
      order: 6,
      isActive: true,
    },
    {
      code: 'DELIVERY_REQUIRE_ZONE',
      name: 'Exigir zona de delivery en pedidos propios',
      description: 'Cuando Delivery Pro está activo, obliga a seleccionar una zona de cobertura para calcular automáticamente el costo de envío.',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: false,
      order: 7,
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
