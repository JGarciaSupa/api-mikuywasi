import { eq, and, or, ilike, desc } from 'drizzle-orm';
import { customerTaxProfiles } from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { BusinessRuleError } from '@/utils/helpers';

// Directorio INDEPENDIENTE de perfiles fiscales (RUC/DNI) — sin relación a
// Customer. Se busca por documento; si existe se reutiliza, si no se agrega.
// Un mismo RUC puede facturar a distintos clientes sin duplicarse aquí.

export async function searchTaxProfiles(search?: string, limit = 20) {
  const db = getTenantDb();
  if (!search?.trim()) {
    return db.select().from(customerTaxProfiles).orderBy(desc(customerTaxProfiles.createdAt)).limit(limit);
  }
  return db.select().from(customerTaxProfiles).where(or(
    ilike(customerTaxProfiles.documentNumber, `%${search.trim()}%`),
    ilike(customerTaxProfiles.legalName, `%${search.trim()}%`),
  )).orderBy(desc(customerTaxProfiles.createdAt)).limit(limit);
}

export async function findTaxProfile(documentType: string, documentNumber: string) {
  const db = getTenantDb();
  const [profile] = await db.select().from(customerTaxProfiles).where(and(
    eq(customerTaxProfiles.documentType, documentType),
    eq(customerTaxProfiles.documentNumber, documentNumber),
  ));
  return profile ?? null;
}

// Busca por documento; si existe lo reutiliza (y opcionalmente actualiza nombre/
// dirección si vinieron datos nuevos), si no existe lo crea.
export async function resolveOrCreateTaxProfile(data: {
  documentType: string;
  documentNumber: string;
  legalName?: string | null;
  taxAddress?: string | null;
}) {
  const db = getTenantDb();
  if (!data.documentType?.trim()) throw new Error('El tipo de documento es obligatorio');
  if (!data.documentNumber?.trim()) throw new Error('El número de documento es obligatorio');

  const documentType = data.documentType.trim();
  const documentNumber = data.documentNumber.trim();

  const existing = await findTaxProfile(documentType, documentNumber);
  if (existing) {
    // Reutiliza — solo completa datos que faltaban, no pisa lo ya guardado.
    if ((data.legalName && !existing.legalName) || (data.taxAddress && !existing.taxAddress)) {
      const [updated] = await db.update(customerTaxProfiles).set({
        legalName: existing.legalName ?? data.legalName ?? null,
        taxAddress: existing.taxAddress ?? data.taxAddress ?? null,
        updatedAt: new Date(),
      }).where(eq(customerTaxProfiles.id, existing.id)).returning();
      return { profile: updated, reused: true };
    }
    return { profile: existing, reused: true };
  }

  const [created] = await db.insert(customerTaxProfiles).values({
    documentType,
    documentNumber,
    legalName: data.legalName || null,
    taxAddress: data.taxAddress || null,
  }).returning();
  return { profile: created, reused: false };
}

/**
 * Guarda en el directorio el cliente de un comprobante recién emitido (o corregido), aunque el
 * cajero haya escrito los datos a mano sin pulsar "Buscar". Nunca pisa datos ya guardados: solo
 * completa los que faltan (la edición manual se hace con updateTaxProfile). No lanza errores:
 * un fallo aquí no debe afectar la venta.
 */
export async function rememberTaxProfileFromDocument(buyer: {
  buyerDocType?: string | null;
  buyerDocNumber?: string | null;
  buyerName?: string | null;
  buyerAddress?: string | null;
  buyerEmail?: string | null;
}) {
  try {
    const documentType = buyer.buyerDocType?.trim();
    const documentNumber = buyer.buyerDocNumber?.trim();
    // Consumidor final / sin documento: no es un cliente identificable
    if (!documentType || !documentNumber || /^0+$/.test(documentNumber)) return null;

    const db = getTenantDb();
    const legalName = buyer.buyerName?.trim() || null;
    const taxAddress = buyer.buyerAddress?.trim() || null;
    const email = buyer.buyerEmail?.trim() || null;

    const existing = await findTaxProfile(documentType, documentNumber);
    if (!existing) {
      const [created] = await db.insert(customerTaxProfiles)
        .values({ documentType, documentNumber, legalName, taxAddress, email })
        .onConflictDoNothing()
        .returning();
      return created ?? null;
    }
    const patch: Partial<typeof customerTaxProfiles.$inferInsert> = {};
    if (!existing.legalName && legalName) patch.legalName = legalName;
    if (!existing.taxAddress && taxAddress) patch.taxAddress = taxAddress;
    if (!existing.email && email) patch.email = email;
    if (Object.keys(patch).length === 0) return existing;
    const [updated] = await db.update(customerTaxProfiles)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(customerTaxProfiles.id, existing.id))
      .returning();
    return updated;
  } catch (e) {
    console.error('[tax-profiles] No se pudo guardar el cliente del comprobante:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** Edición manual desde Clientes → Facturados (el tipo y número de documento no se cambian). */
export async function updateTaxProfile(id: number, data: {
  legalName?: string | null;
  taxAddress?: string | null;
  email?: string | null;
  phone?: string | null;
}) {
  const db = getTenantDb();
  const clean = (v: string | null | undefined) => (v === undefined ? undefined : (v?.trim() || null));
  const patch = {
    legalName: clean(data.legalName),
    taxAddress: clean(data.taxAddress),
    email: clean(data.email),
    phone: clean(data.phone),
  };
  const [updated] = await db.update(customerTaxProfiles)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(customerTaxProfiles.id, id))
    .returning();
  if (!updated) throw new BusinessRuleError('Perfil fiscal no encontrado');
  return updated;
}

export async function deleteTaxProfile(id: number) {
  const db = getTenantDb();
  await db.delete(customerTaxProfiles).where(eq(customerTaxProfiles.id, id));
}
