import { sql, type SQL, type AnyColumn } from 'drizzle-orm';

type Col = AnyColumn | SQL;

/**
 * Condición SQL "este ingreso (cobro) NO fue revertido".
 * Anular el comprobante de un cobro crea un egreso `reference = 'reverso'` del mismo pedido/cuenta
 * en el turno. Cada reverso anula el cobro MÁS ANTIGUO aún vigente de ese pedido/cuenta (misma regla
 * que unreversedSaleIncomes): si una cuenta se anula y se vuelve a cobrar, el cobro nuevo sigue
 * vigente. Antes se descartaban todos los cobros de la cuenta en cuanto había un reverso.
 * Las correcciones por cambio de forma de pago no se emparejan con reversos.
 */
export const notReversedIncomeSql = (c: { id: Col; sessionId: Col; orderId: Col; splitId: Col; reference: Col }) => sql`(
  ${c.reference} IS NOT DISTINCT FROM 'cambio_forma_pago'
  OR (
    SELECT count(*) FROM cash_movements i
     WHERE i.session_id = ${c.sessionId} AND i.movement_type = 'income'
       AND i.order_id IS NOT DISTINCT FROM ${c.orderId} AND i.split_id IS NOT DISTINCT FROM ${c.splitId}
       AND i.reference IS DISTINCT FROM 'cambio_forma_pago' AND i.id <= ${c.id}
  ) > (
    SELECT count(*) FROM cash_movements r
     WHERE r.session_id = ${c.sessionId} AND r.movement_type = 'expense' AND r.reference = 'reverso'
       AND r.order_id IS NOT DISTINCT FROM ${c.orderId} AND r.split_id IS NOT DISTINCT FROM ${c.splitId}
  )
)`;

/** Columnas de cash_movements (o de un alias SQL) para notReversedIncomeSql */
export const movementCols = (alias: string) => ({
  id: sql.raw(`${alias}.id`),
  sessionId: sql.raw(`${alias}.session_id`),
  orderId: sql.raw(`${alias}.order_id`),
  splitId: sql.raw(`${alias}.split_id`),
  reference: sql.raw(`${alias}.reference`),
});
