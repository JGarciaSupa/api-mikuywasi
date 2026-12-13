import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activaciones por caja para Bloque 1B (Anticipos de clientes — adelantos y señas):
// - ENABLE_CUSTOMER_ADVANCES (default false): cero impacto en clientes de producción hasta activarlo por caja.
// - PASSWORD_REFUND_ADVANCE (default true): exige autorización de supervisor al devolver/anular un anticipo.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'ENABLE_CUSTOMER_ADVANCES',
      name: 'Habilitar módulo de Anticipos (adelantos y señas)',
      description: 'Permite registrar anticipos de clientes en caja, emitir recibo ANT y cruzar el saldo al cobrar en POS sin duplicar ingresos en caja.',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: false,
      order: 2,
      isActive: true,
    },
    {
      code: 'PASSWORD_REFUND_ADVANCE',
      name: 'Solicitar contraseña para devolver o anular anticipos',
      description: 'Exige contraseña de supervisor al devolver saldo de un anticipo o anularlo.',
      module: 'caja_chica',
      category: 'Seguridad',
      defaultEnabled: true,
      order: 9,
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
