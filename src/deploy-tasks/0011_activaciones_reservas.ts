import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activación para Bloque 1D (Reservas + Lista de Espera):
// - ENABLE_RESERVATIONS (default false): cero impacto en producción hasta activarlo por caja.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'ENABLE_RESERVATIONS',
      name: 'Habilitar módulo de Reservas y Lista de Espera',
      description: 'Permite gestionar el libro de reservas de mesas, señas/anticipos vinculados y lista de espera en recepción.',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: false,
      order: 4,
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
