import { eq, or, ilike, desc, and, inArray, sql } from 'drizzle-orm';
import {
    customers,
    customerContacts,
    customerAddresses,
    accountsReceivable,
} from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface CreateCustomerInput {
    customerType?: 'person' | 'company';
    firstName: string;
    lastName?: string | null;
    contacts?: { contactType: 'phone' | 'mobile' | 'email'; value: string; isPrimary?: boolean }[];
    addresses?: {
        name?: string | null;
        address: string;
        district?: string | null;
        latitude?: number | null;
        longitude?: number | null;
        deliveryInstructions?: string | null;
        isDefault?: boolean;
    }[];
}

export interface UpdateCustomerInput {
    customerType?: 'person' | 'company';
    firstName?: string;
    lastName?: string | null;
    status?: 'active' | 'inactive';
}

export interface UpdateCustomerCreditInput {
    taxDocType?: string | null;
    taxDocNumber?: string | null;
    creditEnabled?: boolean;
    creditLimit?: number;
    creditDays?: number;
    creditAccountType?: 'corporate' | 'agreement' | 'staff' | 'vip';
    creditBlocked?: boolean;
}

export interface EnableCreditFromTaxProfileInput {
    documentType: string;
    documentNumber: string;
    legalName: string;
    email?: string | null;
    phone?: string | null;
    creditLimit: number;
    creditDays: number;
    creditAccountType?: 'corporate' | 'agreement' | 'staff' | 'vip';
}

function limaTodayIso(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
}

async function computeCreditMetricsMap(customerIds: number[]) {
    const map = new Map<number, { currentDebt: number; overdueDebt: number; overdueCount: number }>();
    if (customerIds.length === 0) return map;
    const db = getTenantDb();
    const today = limaTodayIso();
    const openRows = await db
        .select({
            customerId: accountsReceivable.customerId,
            balance: accountsReceivable.balance,
            dueDate: accountsReceivable.dueDate,
        })
        .from(accountsReceivable)
        .where(
            and(
                inArray(accountsReceivable.customerId, customerIds),
                inArray(accountsReceivable.status, ['pending', 'partial', 'overdue']),
            ),
        );

    for (const row of openRows) {
        const cur = map.get(row.customerId) ?? { currentDebt: 0, overdueDebt: 0, overdueCount: 0 };
        const bal = Number(row.balance ?? 0);
        cur.currentDebt = Math.round((cur.currentDebt + bal) * 100) / 100;
        if (String(row.dueDate) < today && bal > 0) {
            cur.overdueDebt = Math.round((cur.overdueDebt + bal) * 100) / 100;
            cur.overdueCount += 1;
        }
        map.set(row.customerId, cur);
    }
    return map;
}

// ── Queries ────────────────────────────────────────────────────────────────────

// Búsqueda para el buscador rápido (pedidos) y el listado de gestión — por nombre
// o por cualquier contacto (teléfono/email). No es una búsqueda exacta: cualquier
// coincidencia parcial aparece, el usuario elige o crea uno nuevo (teléfono no es único).
export async function searchCustomers(search?: string, limit = 20, creditOnly = false) {
    const db = getTenantDb();

    const searchCond = search?.trim()
        ? or(
            ilike(customers.firstName, `%${search.trim()}%`),
            ilike(customers.lastName, `%${search.trim()}%`),
            ilike(customers.taxDocNumber, `%${search.trim()}%`),
            ilike(customerContacts.value, `%${search.trim()}%`),
        )
        : undefined;

    const whereCond = creditOnly
        ? (searchCond ? and(eq(customers.creditEnabled, true), searchCond) : eq(customers.creditEnabled, true))
        : searchCond;

    const rows = search?.trim()
        ? await db
            .selectDistinct({ customer: customers })
            .from(customers)
            .leftJoin(customerContacts, eq(customerContacts.customerId, customers.id))
            .where(whereCond)
            .orderBy(desc(customers.createdAt))
            .limit(limit)
        : await db.select({ customer: customers }).from(customers)
            .where(whereCond)
            .orderBy(desc(customers.createdAt)).limit(limit);

    const customerIds = rows.map((r) => r.customer.id);
    if (customerIds.length === 0) return [];

    const [contacts, addresses, creditMap] = await Promise.all([
        db.select().from(customerContacts)
            .where(inArray(customerContacts.customerId, customerIds)),
        db.select().from(customerAddresses)
            .where(inArray(customerAddresses.customerId, customerIds)),
        computeCreditMetricsMap(customerIds),
    ]);

    return rows.map((r) => {
        const metrics = creditMap.get(r.customer.id) ?? { currentDebt: 0, overdueDebt: 0, overdueCount: 0 };
        const limitVal = Number(r.customer.creditLimit ?? 0);
        return {
            ...r.customer,
            currentDebt: metrics.currentDebt,
            overdueDebt: metrics.overdueDebt,
            overdueCount: metrics.overdueCount,
            availableCredit: Math.max(0, Math.round((limitVal - metrics.currentDebt) * 100) / 100),
            contacts: contacts.filter((c) => c.customerId === r.customer.id),
            addresses: addresses.filter((a) => a.customerId === r.customer.id),
        };
    });
}

export async function getCustomerById(id: number) {
    const db = getTenantDb();
    const [customer] = await db.select().from(customers).where(eq(customers.id, id));
    if (!customer) return null;

    const [contacts, addresses, creditMap] = await Promise.all([
        db.select().from(customerContacts).where(eq(customerContacts.customerId, id)),
        db.select().from(customerAddresses).where(eq(customerAddresses.customerId, id)),
        computeCreditMetricsMap([id]),
    ]);

    const metrics = creditMap.get(id) ?? { currentDebt: 0, overdueDebt: 0, overdueCount: 0 };
    const limitVal = Number(customer.creditLimit ?? 0);
    return {
        ...customer,
        currentDebt: metrics.currentDebt,
        overdueDebt: metrics.overdueDebt,
        overdueCount: metrics.overdueCount,
        availableCredit: Math.max(0, Math.round((limitVal - metrics.currentDebt) * 100) / 100),
        contacts,
        addresses,
    };
}

// ── Mutations ──────────────────────────────────────────────────────────────────

// Alta rápida (usada tanto desde el flujo de pedido como desde la pantalla de
// gestión): crea el cliente y, si se envían, su primer contacto/dirección/perfil
// fiscal en la misma operación.
export async function createCustomer(data: CreateCustomerInput) {
    const db = getTenantDb();
    if (!data.firstName?.trim()) throw new Error('El nombre del cliente es obligatorio');

    try {
        return await db.transaction(async (tx) => {
            const [customer] = await tx.insert(customers).values({
                customerType: data.customerType ?? 'person',
                firstName: data.firstName.trim(),
                lastName: data.lastName?.trim() || null,
            }).returning();

            if (data.contacts?.length) {
                await tx.insert(customerContacts).values(
                    data.contacts
                        .filter((c) => c.value?.trim())
                        .map((c) => ({ customerId: customer.id, contactType: c.contactType, value: c.value.trim(), isPrimary: c.isPrimary ?? false })),
                );
            }

            const validAddresses = data.addresses?.filter((a) => a.address?.trim()) ?? [];
            if (validAddresses.length) {
                await tx.insert(customerAddresses).values(
                    validAddresses.map((a, i) => ({
                        customerId: customer.id,
                        name: a.name || null,
                        address: a.address.trim(),
                        district: a.district || null,
                        latitude: a.latitude != null ? String(a.latitude) : null,
                        longitude: a.longitude != null ? String(a.longitude) : null,
                        deliveryInstructions: a.deliveryInstructions || null,
                        // Si ninguna viene marcada como predeterminada, la primera lo es.
                        isDefault: a.isDefault ?? (i === 0 && !validAddresses.some((x) => x.isDefault)),
                    })),
                );
            }

            return getCustomerByIdTx(tx, customer.id);
        });
    } catch (err: any) {
        if (err.code === '23505' && err.message?.includes('customer_contacts')) {
            throw new Error('El número de teléfono o correo ya se encuentra registrado en otro cliente.');
        }
        throw err;
    }
}

async function getCustomerByIdTx(tx: any, id: number) {
    const [customer] = await tx.select().from(customers).where(eq(customers.id, id));
    const [contacts, addresses] = await Promise.all([
        tx.select().from(customerContacts).where(eq(customerContacts.customerId, id)),
        tx.select().from(customerAddresses).where(eq(customerAddresses.customerId, id)),
    ]);
    return { ...customer, contacts, addresses };
}

export async function updateCustomer(id: number, data: UpdateCustomerInput) {
    const db = getTenantDb();
    const [existing] = await db.select().from(customers).where(eq(customers.id, id));
    if (!existing) throw new Error('Cliente no encontrado');

    const [updated] = await db.update(customers).set({
        ...(data.customerType !== undefined && { customerType: data.customerType }),
        ...(data.firstName !== undefined && { firstName: data.firstName.trim() }),
        ...(data.lastName !== undefined && { lastName: data.lastName?.trim() || null }),
        ...(data.status !== undefined && { status: data.status }),
        updatedAt: new Date(),
    }).where(eq(customers.id, id)).returning();

    return updated;
}

export async function updateCustomerCredit(id: number, data: UpdateCustomerCreditInput) {
    const db = getTenantDb();
    const [existing] = await db.select().from(customers).where(eq(customers.id, id));
    if (!existing) throw new Error('Cliente no encontrado');

    if (data.creditLimit !== undefined && (!Number.isFinite(data.creditLimit) || data.creditLimit < 0)) {
        throw new Error('La línea de crédito debe ser mayor o igual a 0');
    }
    if (data.creditDays !== undefined && (!Number.isInteger(data.creditDays) || data.creditDays < 1 || data.creditDays > 365)) {
        throw new Error('Los días de plazo deben estar entre 1 y 365');
    }

    await db.update(customers).set({
        ...(data.taxDocType !== undefined && { taxDocType: data.taxDocType?.trim() || null }),
        ...(data.taxDocNumber !== undefined && { taxDocNumber: data.taxDocNumber?.trim() || null }),
        ...(data.creditEnabled !== undefined && { creditEnabled: data.creditEnabled }),
        ...(data.creditLimit !== undefined && { creditLimit: (Math.round(data.creditLimit * 100) / 100).toFixed(2) }),
        ...(data.creditDays !== undefined && { creditDays: data.creditDays }),
        ...(data.creditAccountType !== undefined && { creditAccountType: data.creditAccountType }),
        ...(data.creditBlocked !== undefined && { creditBlocked: data.creditBlocked }),
        updatedAt: new Date(),
    }).where(eq(customers.id, id));

    return getCustomerById(id);
}

// Puente Clientes Facturados (RUC/DNI) ↔ Cuenta Corriente (customers):
// Si ya existe un cliente con ese taxDocNumber lo actualiza; si no, crea el cliente corporativo/persona con crédito activo.
export async function enableCreditFromTaxProfile(input: EnableCreditFromTaxProfileInput) {
    const db = getTenantDb();
    const docNum = (input.documentNumber ?? '').trim();
    const docType = (input.documentType ?? 'RUC').trim().toUpperCase();
    const name = (input.legalName ?? '').trim() || docNum;
    if (!docNum) throw new Error('El número de documento es obligatorio');
    if (!Number.isFinite(input.creditLimit) || input.creditLimit < 0) {
        throw new Error('La línea de crédito debe ser mayor o igual a 0');
    }
    if (!Number.isInteger(input.creditDays) || input.creditDays < 1 || input.creditDays > 365) {
        throw new Error('Los días de plazo deben estar entre 1 y 365');
    }

    const [existing] = await db
        .select()
        .from(customers)
        .where(eq(customers.taxDocNumber, docNum))
        .limit(1);

    if (existing) {
        return updateCustomerCredit(existing.id, {
            taxDocType: docType,
            taxDocNumber: docNum,
            creditEnabled: true,
            creditLimit: input.creditLimit,
            creditDays: input.creditDays,
            creditAccountType: input.creditAccountType ?? (docType === 'RUC' ? 'corporate' : 'vip'),
            creditBlocked: false,
        });
    }

    const [created] = await db
        .insert(customers)
        .values({
            customerType: docType === 'RUC' ? 'company' : 'person',
            firstName: name.slice(0, 100),
            lastName: null,
            taxDocType: docType,
            taxDocNumber: docNum,
            creditEnabled: true,
            creditLimit: (Math.round(input.creditLimit * 100) / 100).toFixed(2),
            creditDays: input.creditDays,
            creditAccountType: input.creditAccountType ?? (docType === 'RUC' ? 'corporate' : 'vip'),
            creditBlocked: false,
        })
        .returning();

    // Agregar contactos opcionales sin fallar si ya existen en otro cliente
    const optionalContacts: { contactType: 'email' | 'phone'; value: string }[] = [];
    if (input.email?.trim()) optionalContacts.push({ contactType: 'email', value: input.email.trim() });
    if (input.phone?.trim()) optionalContacts.push({ contactType: 'phone', value: input.phone.trim() });
    for (const contact of optionalContacts) {
        await db
            .insert(customerContacts)
            .values({ customerId: created.id, contactType: contact.contactType, value: contact.value, isPrimary: true })
            .onConflictDoNothing();
    }

    return getCustomerById(created.id);
}

// ── Contactos ──────────────────────────────────────────────────────────────────

export async function addContact(customerId: number, data: { contactType: 'phone' | 'mobile' | 'email'; value: string; isPrimary?: boolean }) {
    const db = getTenantDb();
    if (!data.value?.trim()) throw new Error('El contacto no puede estar vacío');
    const [row] = await db.insert(customerContacts).values({
        customerId, contactType: data.contactType, value: data.value.trim(), isPrimary: data.isPrimary ?? false,
    }).returning();
    return row;
}

export async function deleteContact(id: number) {
    const db = getTenantDb();
    await db.delete(customerContacts).where(eq(customerContacts.id, id));
}

// ── Direcciones ────────────────────────────────────────────────────────────────

export async function addAddress(customerId: number, data: {
    name?: string | null; address: string; district?: string | null;
    latitude?: number | null; longitude?: number | null; deliveryInstructions?: string | null; isDefault?: boolean;
}) {
    const db = getTenantDb();
    if (!data.address?.trim()) throw new Error('La dirección no puede estar vacía');
    const [row] = await db.insert(customerAddresses).values({
        customerId,
        name: data.name || null,
        address: data.address.trim(),
        district: data.district || null,
        latitude: data.latitude != null ? String(data.latitude) : null,
        longitude: data.longitude != null ? String(data.longitude) : null,
        deliveryInstructions: data.deliveryInstructions || null,
        isDefault: data.isDefault ?? false,
    }).returning();
    return row;
}

export async function deleteAddress(id: number) {
    const db = getTenantDb();
    await db.delete(customerAddresses).where(eq(customerAddresses.id, id));
}

// Los perfiles fiscales (RUC/DNI) ya NO viven aquí — son un directorio
// independiente, sin relación a Customer. Ver tax-profiles.service.ts.
