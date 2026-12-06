import { orders, prebillPrintLogs } from '@/db/tenant/schema';
import { eq, sql } from 'drizzle-orm';
import { getTenantDb } from '@/utils/tenant-context';

export interface LogPrebillPrintInput {
  orderId: string;
  splitId?: number | null;
  printerId?: number | null;
  printedById?: number | null;
}

/**
 * Registra cada impresión/reimpresión de pre-cuenta de un pedido (antifraude)
 * e incrementa atómicamente `orders.prebill_print_count`.
 */
export async function logOrderPrebillPrint(input: LogPrebillPrintInput) {
  const db = getTenantDb();

  const [order] = await db
    .select({
      id: orders.id,
      branchId: orders.branchId,
      tableId: orders.tableId,
      total: orders.total,
      prebillPrintCount: orders.prebillPrintCount,
    })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .limit(1);

  if (!order) {
    throw new Error('Pedido no encontrado');
  }

  const [updatedOrder] = await db
    .update(orders)
    .set({
      prebillPrintCount: sql`${orders.prebillPrintCount} + 1`,
    })
    .where(eq(orders.id, input.orderId))
    .returning({ prebillPrintCount: orders.prebillPrintCount });

  const printNumber = updatedOrder?.prebillPrintCount ?? (order.prebillPrintCount + 1);

  const [log] = await db
    .insert(prebillPrintLogs)
    .values({
      branchId: order.branchId,
      orderId: order.id,
      splitId: input.splitId ?? null,
      tableId: order.tableId ?? null,
      printNumber,
      printedById: input.printedById ?? null,
      printerId: input.printerId ?? null,
      orderTotalSnapshot: order.total,
    })
    .returning();

  return {
    log,
    printNumber,
  };
}
