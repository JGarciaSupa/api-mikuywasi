import type { DeployTaskContext } from '../deploy/types';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

// Activaciones por caja para Bloque 1C (Cuentas por Cobrar + Factura al Crédito SUNAT):
// - ENABLE_ACCOUNTS_RECEIVABLE (default false): cero impacto en producción hasta activar por caja.
// - BLOCK_CREDIT_ON_OVERDUE (default true): bloquea nuevas ventas al crédito si el cliente tiene mora.
// - PASSWORD_REVERSE_AR_PAYMENT (default true): exige contraseña de supervisor al revertir un abono.
export default async function run({ log }: DeployTaskContext) {
  const items = [
    {
      code: 'ENABLE_ACCOUNTS_RECEIVABLE',
      name: 'Habilitar Cuentas por Cobrar y Ventas al Crédito',
      description: 'Permite vender al crédito a clientes con línea aprobada, emitir Facturas al Crédito SUNAT con cuotas y cobrar abonos en caja.',
      module: 'caja_chica',
      category: 'Caja',
      defaultEnabled: false,
      order: 3,
      isActive: true,
    },
    {
      code: 'BLOCK_CREDIT_ON_OVERDUE',
      name: 'Bloquear ventas al crédito con cuotas vencidas',
      description: 'Impide emitir nuevas ventas al crédito a un cliente mientras tenga cuentas por cobrar vencidas.',
      module: 'caja_chica',
      category: 'Seguridad',
      defaultEnabled: true,
      order: 10,
      isActive: true,
    },
    {
      code: 'PASSWORD_REVERSE_AR_PAYMENT',
      name: 'Solicitar contraseña para revertir abonos de CxC',
      description: 'Exige contraseña de supervisor al revertir un abono de cuentas por cobrar.',
      module: 'caja_chica',
      category: 'Seguridad',
      defaultEnabled: true,
      order: 11,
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
