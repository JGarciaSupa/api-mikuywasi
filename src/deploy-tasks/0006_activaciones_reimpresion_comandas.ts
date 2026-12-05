import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activaciones por caja para reimpresión autorizada de comandas (04/12/2026):
// - PASSWORD_REPRINT_COMANDA: exige autorización de supervisor (contraseña o WhatsApp) al reimprimir comandas.
// - COMANDA_REPRINT_REASON_CATALOG: exige elegir motivo del catálogo en lugar de texto libre.
// El catálogo de activaciones vive en la BD master; seed-activations.ts no corre al desplegar.
// Idempotente: si ya existe el código, solo se actualizan nombre, descripción, módulo, categoría y orden.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'PASSWORD_REPRINT_COMANDA',
      name: 'Solicitar autorización para reimprimir comandas',
      description: 'Requiere autorización de supervisor (contraseña o código remoto por WhatsApp) para reimprimir comandas físicas en cocina/bar.',
      module: 'caja_chica',
      category: 'Seguridad',
      defaultEnabled: true,
      order: 6,
      isActive: true,
    },
    {
      code: 'COMANDA_REPRINT_REASON_CATALOG',
      name: 'Usar listado de motivos al reimprimir comandas',
      description: 'Al reimprimir una comanda, el usuario deberá seleccionar un motivo del catálogo configurado. Si está desactivado, ingresará un motivo libre obligatorio.',
      module: 'caja_chica',
      category: 'Pedidos',
      defaultEnabled: false,
      order: 7,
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
