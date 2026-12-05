import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import {
  billingDocuments,
  billingDocumentLines,
  branches,
  brands,
  orderItems,
} from '@/db/tenant/schema';
import { getTenantDb, getTenantId } from '@/utils/tenant-context';
import { obtenerCdrBuffer, obtenerXmlBuffer } from '@/utils/facturador-client';
import { aggregateTaxBreakdown, type TaxSnapshotEntry } from '../shared/taxes.service';
import { getDocumentLogoDataUrl } from '../shared/document-logo.service';
import { resolveEmisor } from '../admin/documents/billing.service';
import { roundMoney, toNum } from '../admin/warehouse/shared/numbers';
import type { ConsultaComprobanteInput } from '../../validations/client/billing-consulta.validation';

// ── Constantes y errores ──────────────────────────────────────────────────────

const DOWNLOAD_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutos
const DOWNLOAD_TOKEN_PURPOSE = 'public_cpe_download' as const;
const NOT_FOUND_MESSAGE = 'No se encontró un comprobante electrónico con los datos ingresados';

const SUNAT_CODE_TO_DOC_TYPE = {
  '01': 'factura',
  '03': 'boleta',
  '07': 'nota_de_credito',
} as const;

export class PublicConsultaError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = 'PublicConsultaError';
  }
}

export interface PublicDownloadTokenPayload {
  purpose: typeof DOWNLOAD_TOKEN_PURPOSE;
  tenantId: number;
  documentId: number;
  voucherId: number;
  xmlFilename: string;
  exp: number;
}

// ── Helpers de firma HMAC (aislados del JWT de sesión) ────────────────────────

function getDownloadSigningKey(): string {
  const baseSecret = process.env.JWT_SECRET;
  if (!baseSecret) {
    throw new Error('JWT_SECRET no está configurado');
  }
  return `${baseSecret}:public-cpe-download`;
}

export function signPublicDownloadToken(
  payload: Omit<PublicDownloadTokenPayload, 'purpose' | 'exp'>,
  ttlMs = DOWNLOAD_TOKEN_TTL_MS,
): string {
  const fullPayload: PublicDownloadTokenPayload = {
    ...payload,
    purpose: DOWNLOAD_TOKEN_PURPOSE,
    exp: Date.now() + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf-8').toString('base64url');
  const signature = createHmac('sha256', getDownloadSigningKey())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyPublicDownloadToken(
  token: string,
  expectedTenantId: number,
): PublicDownloadTokenPayload {
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new PublicConsultaError('El enlace de descarga es inválido. Vuelve a consultar el comprobante.', 401);
  }

  const [encoded, providedSig] = parts;
  const expectedSig = createHmac('sha256', getDownloadSigningKey())
    .update(encoded)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf-8');
  const expectedBuf = Buffer.from(expectedSig, 'utf-8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new PublicConsultaError('El enlace de descarga es inválido. Vuelve a consultar el comprobante.', 401);
  }

  let payload: PublicDownloadTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as PublicDownloadTokenPayload;
  } catch {
    throw new PublicConsultaError('El enlace de descarga es inválido. Vuelve a consultar el comprobante.', 401);
  }

  if (payload.purpose !== DOWNLOAD_TOKEN_PURPOSE) {
    throw new PublicConsultaError('El enlace de descarga es inválido. Vuelve a consultar el comprobante.', 401);
  }

  if (typeof payload.exp !== 'number' || Date.now() > payload.exp) {
    throw new PublicConsultaError('El tiempo para descargar expiró. Vuelve a consultar el comprobante.', 401);
  }

  if (payload.tenantId !== expectedTenantId) {
    throw new PublicConsultaError('El enlace de descarga no corresponde a este comercio.', 403);
  }

  return payload;
}

// ── Helpers de dominio ────────────────────────────────────────────────────────

function padSequential(n: number): string {
  return String(n).padStart(8, '0');
}

function limaDateStr(d: Date): string {
  const lima = new Date(d.getTime() - 5 * 60 * 60 * 1000);
  return lima.toISOString().slice(0, 10);
}

/**
 * Un comprobante es consultable públicamente solo si es electrónico (01/03/07) y:
 * - fue aceptado por SUNAT y está vigente (`status = 'issued' && sunatStatus = 'ACEPTADO'`), o
 * - fue aceptado y luego anulado mediante Nota de Crédito aceptada (`status = 'voided' && voidedSunatStatus = 'ACEPTADO'`).
 * Nota: al anular con NC aceptada, `billing.service.ts` cambia `sunatStatus` a `'RECHAZADO'`,
 * por eso se valida `voidedSunatStatus === 'ACEPTADO'` para no ocultar documentos anulados.
 */
function isPubliclyConsultableElectronicDoc(doc: {
  documentType: string;
  status: string;
  sunatStatus: string | null;
  voidedSunatStatus: string | null;
}): boolean {
  if (doc.documentType !== 'factura' && doc.documentType !== 'boleta' && doc.documentType !== 'nota_de_credito') {
    return false;
  }
  if (doc.status === 'issued' && doc.sunatStatus === 'ACEPTADO') {
    return true;
  }
  if (doc.status === 'voided' && doc.voidedSunatStatus === 'ACEPTADO') {
    return true;
  }
  return false;
}

// ── Consulta pública ──────────────────────────────────────────────────────────

export async function consultarComprobantePublico(input: ConsultaComprobanteInput) {
  const db = getTenantDb();
  const tenantId = getTenantId();

  const expectedDocType = SUNAT_CODE_TO_DOC_TYPE[input.documentType];
  const documentNumber = `${input.series}-${padSequential(input.sequential)}`;

  const [doc] = await db
    .select()
    .from(billingDocuments)
    .where(and(
      eq(billingDocuments.documentNumber, documentNumber),
      eq(billingDocuments.documentType, expectedDocType),
    ))
    .limit(1);

  if (!doc || !doc.issuedAt || !isPubliclyConsultableElectronicDoc(doc)) {
    throw new PublicConsultaError(NOT_FOUND_MESSAGE, 404);
  }

  // Validar fecha de emisión en zona horaria de Lima y monto total exacto (2 decimales)
  const docLimaDate = limaDateStr(new Date(doc.issuedAt));
  if (docLimaDate !== input.issueDate) {
    throw new PublicConsultaError(NOT_FOUND_MESSAGE, 404);
  }

  if (roundMoney(toNum(doc.total)) !== roundMoney(input.total)) {
    throw new PublicConsultaError(NOT_FOUND_MESSAGE, 404);
  }

  // Cargar líneas y desglose de impuestos (solo para representación impresa)
  const rawLines = await db
    .select()
    .from(billingDocumentLines)
    .where(eq(billingDocumentLines.documentId, doc.id));

  const itemIds = rawLines.map((l) => l.orderItemId).filter((v): v is number => v != null);
  const itemSnapshots = itemIds.length
    ? await db
        .select({ id: orderItems.id, taxSnapshot: orderItems.taxSnapshot })
        .from(orderItems)
        .where(inArray(orderItems.id, itemIds))
    : [];
  const snapshotByItemId = new Map(itemSnapshots.map((r) => [r.id, r.taxSnapshot as TaxSnapshotEntry[] | null]));

  const lines = rawLines.map((l) => ({
    id: l.id,
    productName: l.productName,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    alternativesDesc: l.alternativesDesc,
    packagingFee: l.packagingFee,
    subtotal: l.subtotal,
    taxAmount: l.taxAmount,
    lineTotal: l.lineTotal,
    notes: null,
    taxes: (l.orderItemId != null ? snapshotByItemId.get(l.orderItemId) : null) ?? null,
  }));
  const taxBreakdown = aggregateTaxBreakdown(lines.map((l) => l.taxes));

  // Datos públicos de sucursal
  const [branch] = await db
    .select({
      name: branches.name,
      phone: branches.phone,
      email: branches.email,
      address: branches.address,
    })
    .from(branches)
    .where(eq(branches.id, doc.branchId));

  // Datos del emisor (snapshot congelado o fallback) + logo en data URL PNG
  const [brand] = await db.select({ logo: brands.logo }).from(brands).limit(1);
  let emisorRuc = doc.emisorRuc?.trim() ?? '';
  let emisorName = doc.emisorName?.trim() ?? '';
  let emisorAddress = doc.emisorAddress?.trim() ?? '';

  if (!emisorRuc && !emisorName) {
    const resolved = await resolveEmisor(db, doc.branchId);
    emisorRuc = resolved.ruc;
    emisorName = resolved.name;
    emisorAddress = resolved.address;
  }

  const emisor = {
    ruc: emisorRuc,
    name: emisorName,
    address: emisorAddress,
    logoUrl: await getDocumentLogoDataUrl(brand?.logo ?? null),
  };

  const issueDate = new Date(doc.issuedAt);
  const currencyLabel = doc.currency === 'USD' ? 'Dólares' : 'Soles';
  const serviceAmount = Math.max(roundMoney(toNum(doc.total) - toNum(doc.subtotal) - toNum(doc.taxAmount)), 0);
  const buyerDocLabel =
    doc.buyerDocType === 'RUC' ? 'R.U.C'
      : doc.buyerDocType === 'DNI' ? 'D.N.I'
        : doc.buyerDocType === 'CE' ? 'C.E.'
          : doc.buyerDocType ?? null;

  const xmlFilename = doc.xmlFilename
    ?? (emisor.ruc ? `${emisor.ruc}-${input.documentType}-${doc.series}-${padSequential(doc.sequential)}` : doc.documentNumber);

  const isVoided = doc.status === 'voided';
  const canDownloadFacturadorFiles = doc.facturadorComprobanteId != null;
  const downloadToken = canDownloadFacturadorFiles
    ? signPublicDownloadToken({
        tenantId,
        documentId: doc.id,
        voucherId: doc.facturadorComprobanteId!,
        xmlFilename,
      })
    : null;

  // Payload saneado: omite createdBy, orderId, orderTrackingCode, paymentPending*, voidedBy,
  // voidedReason, retenciones/propinas internas y notas operativas.
  const sanitizedDocument = {
    id: doc.id,
    documentType: doc.documentType,
    series: doc.series,
    sequential: doc.sequential,
    documentNumber: doc.documentNumber,
    buyerDocType: doc.buyerDocType,
    buyerDocNumber: doc.buyerDocNumber,
    buyerName: doc.buyerName,
    buyerAddress: doc.buyerAddress,
    subtotal: doc.subtotal,
    taxRate: doc.taxRate,
    taxAmount: doc.taxAmount,
    total: doc.total,
    currency: doc.currency,
    status: doc.status,
    sunatStatus: isVoided ? 'ANULADO' : doc.sunatStatus,
    sunatCode: doc.sunatCode,
    xmlHash: doc.xmlHash,
    issuedAt: issueDate.toISOString(),
    notes: null,
    createdBy: null,
  };

  return {
    status: isVoided ? ('ANULADO' as const) : ('ACEPTADO' as const),
    isVoided,
    voidedCreditNoteNumber: isVoided ? (doc.voidedTicket ?? null) : null,
    xmlFilename,
    downloadToken,
    downloads: {
      pdf: true,
      xml: canDownloadFacturadorFiles,
      cdr: canDownloadFacturadorFiles,
    },
    receipt: {
      document: sanitizedDocument,
      lines,
      courtesyLines: [],
      taxBreakdown,
      emisor,
      branch: {
        name: branch?.name ?? '',
        phone: branch?.phone ?? null,
        email: branch?.email ?? null,
        address: branch?.address?.fullAddress ?? null,
      },
      paymentSummary: null,
      meta: {
        issueDateTime: issueDate.toISOString(),
        dueDate: issueDate.toISOString(),
        currencyLabel,
        paymentMethod: null,
        creditDays: null,
        purchaseOrder: null,
        advanceAmount: '0.00',
        serviceAmount: String(serviceAmount.toFixed(2)),
        buyerDocLabel,
        discountAmount: '0.00',
        discountMotivo: null,
        orderTrackingCode: null,
      },
    },
  };
}

// ── Descarga pública de XML / CDR ─────────────────────────────────────────────

export async function descargarArchivoComprobantePublico(
  token: string,
  format: 'xml' | 'cdr',
): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
  const db = getTenantDb();
  const tenantId = getTenantId();

  const payload = verifyPublicDownloadToken(token, tenantId);

  const [doc] = await db
    .select({
      id: billingDocuments.id,
      documentType: billingDocuments.documentType,
      status: billingDocuments.status,
      sunatStatus: billingDocuments.sunatStatus,
      voidedSunatStatus: billingDocuments.voidedSunatStatus,
      facturadorComprobanteId: billingDocuments.facturadorComprobanteId,
      xmlFilename: billingDocuments.xmlFilename,
    })
    .from(billingDocuments)
    .where(eq(billingDocuments.id, payload.documentId))
    .limit(1);

  if (
    !doc
    || !isPubliclyConsultableElectronicDoc(doc)
    || doc.facturadorComprobanteId !== payload.voucherId
  ) {
    throw new PublicConsultaError('El archivo solicitado no está disponible para este comprobante.', 404);
  }

  const baseName = doc.xmlFilename || payload.xmlFilename;

  if (format === 'xml') {
    const file = await obtenerXmlBuffer(payload.voucherId);
    return {
      buffer: file.buffer,
      contentType: file.contentType || 'application/xml; charset=utf-8',
      filename: `${baseName}.xml`,
    };
  }

  const file = await obtenerCdrBuffer(payload.voucherId);
  const isXmlCdr = file.contentType.includes('xml');
  return {
    buffer: file.buffer,
    contentType: file.contentType || 'application/zip',
    filename: `R-${baseName}.${isXmlCdr ? 'xml' : 'zip'}`,
  };
}
