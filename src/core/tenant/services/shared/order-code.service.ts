import { sql, type SQL, type AnyColumn } from 'drizzle-orm';

// Código visible de un pedido y de sus cuentas divididas: "#20260090" o, si el cobro/documento es
// de una cuenta dividida, "#20260090-1", "-2"… (orden de creación de las cuentas del pedido).
// El sufijo es fijo para la cuenta: si se anula y el pedido se reabre, conserva su número.
// No cambia orders.tracking_code ni la numeración de los demás pedidos.

type Col = AnyColumn | SQL;

/** Código del pedido con sufijo de cuenta dividida (null si no hay tracking code). */
export const orderCodeSql = (trackingCode: Col, orderId: Col, splitId: Col) => sql<string | null>`CASE
  WHEN ${trackingCode} IS NULL THEN NULL
  WHEN ${splitId} IS NULL THEN ${trackingCode}
  ELSE ${trackingCode} || '-' || (
    SELECT count(*) FROM order_splits s2 WHERE s2.order_id = ${orderId} AND s2.id <= ${splitId}
  )::text
END`;

/** Sufijo en JS a partir de la posición de la cuenta (1, 2, …) */
export const orderCodeWithSplit = (trackingCode: string | null | undefined, splitSeq: number | null | undefined) =>
  trackingCode ? (splitSeq ? `${trackingCode}-${splitSeq}` : trackingCode) : null;

/**
 * Comprobante de venta de un cobro (movimiento de caja): el del mismo pedido/cuenta, emitido más
 * cerca del momento del cobro (un pedido anulado y vuelto a cobrar tiene dos comprobantes).
 * Con `reference`, un reverso prefiere el comprobante ANULADO (un cobro usa solo la cercanía en el tiempo).
 */
export const movementDocumentSql = (
  field: 'document_number' | 'document_type',
  orderId: Col,
  splitId: Col,
  createdAt: Col,
  reference?: Col,
) => sql<string | null>`(
  SELECT bd.${sql.raw(field)} FROM billing_documents bd
   WHERE bd.order_id = ${orderId}
     AND bd.split_id IS NOT DISTINCT FROM ${splitId}
     AND bd.document_type IN ('factura', 'boleta', 'nota_de_venta')
   ORDER BY ${reference ? sql`(CASE WHEN ${reference} IS NOT DISTINCT FROM 'reverso' THEN bd.status = 'voided' ELSE false END) DESC,` : sql``}
            abs(extract(epoch FROM (bd.issued_at - ${createdAt}))) ASC
   LIMIT 1
)`;
