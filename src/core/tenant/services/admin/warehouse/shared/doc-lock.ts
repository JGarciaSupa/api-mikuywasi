import { sql } from 'drizzle-orm';
import type { TenantDb } from '../../../../../../utils/tenant-context';

/**
 * Bloquea el documento dentro de la transacción y vuelve a validar su estado: un doble clic en
 * "Procesar" o "Anular" (o dos usuarios a la vez) ya no mueve el stock dos veces; la segunda espera
 * al bloqueo, ve el estado nuevo y se rechaza.
 */
export async function lockDocumentStatus(tx: TenantDb, table: string, id: number, expected: string[], label: string) {
  const res = await tx.execute<{ status: string }>(sql`SELECT status FROM ${sql.identifier(table)} WHERE id = ${id} FOR UPDATE`);
  const status = res.rows[0]?.status;
  if (!status) throw new Error(`${label} no encontrado`);
  if (!expected.includes(status)) {
    throw new Error(`${label} ya fue procesado o anulado mientras tanto (estado: ${status}). Recarga la pantalla.`);
  }
}
