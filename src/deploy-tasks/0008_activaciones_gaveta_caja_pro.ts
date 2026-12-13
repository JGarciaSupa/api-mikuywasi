import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activaciones por caja para Bloque 1A (Caja Pro — Gaveta auditada y parametrizada):
// - ENABLE_DRAWER_OPEN_WITHOUT_SALE (default false): habilita botón de abrir gaveta sin venta si la impresora tiene openDrawer=true.
// - PASSWORD_DRAWER_OPEN (default true): exige contraseña de supervisor al abrir gaveta sin venta.
// - DRAWER_OPEN_ONLY_ON_CASH (default true): dispara apertura automática solo cuando el cobro incluye efectivo.
// El catálogo de activaciones vive en la BD master; seed-activations.ts no corre al desplegar.
// Idempotente: si ya existe el código, solo se actualizan metadatos sin sobreescribir overrides de cajas.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'ENABLE_DRAWER_OPEN_WITHOUT_SALE',
      name: 'Permitir abrir gaveta sin venta (auditado)',
      description: 'Habilita el botón para abrir el cajón de efectivo sin realizar una venta cuando la impresora de caja tiene gaveta activa. Queda registrado en auditoría.',
      module: 'caja_chica',
      category: 'Seguridad',
      defaultEnabled: false,
      order: 7,
      isActive: true,
    },
    {
      code: 'PASSWORD_DRAWER_OPEN',
      name: 'Solicitar contraseña para abrir gaveta sin venta',
      description: 'Requiere autorización de supervisor al abrir la gaveta de efectivo sin venta.',
      module: 'caja_chica',
      category: 'Seguridad',
      defaultEnabled: true,
      order: 8,
      isActive: true,
    },
    {
      code: 'DRAWER_OPEN_ONLY_ON_CASH',
      name: 'Abrir gaveta solo en cobros con efectivo',
      description: 'Cuando la impresora tiene gaveta activa, dispara la apertura automática únicamente si el cobro incluye efectivo (evita abrir en pagos 100% digitales).',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: true,
      order: 1,
      isActive: true,
    },
  ];

  // El seed inserta ids fijos: se alinea la secuencia antes de insertar sin id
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
