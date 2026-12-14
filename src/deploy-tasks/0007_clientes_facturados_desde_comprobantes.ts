import { sql } from 'drizzle-orm';
import type { DeployTaskContext } from '../deploy/types';
import { forEachTenant } from '../deploy/tenants';

// Clientes → Facturados (10/12/2026): antes solo se guardaba el cliente si el cajero pulsaba "Buscar"
// al cobrar; desde ahora se guarda al emitir. Esta tarea completa el directorio con los clientes de los
// comprobantes ya emitidos (el más reciente por documento). Idempotente: ON CONFLICT DO NOTHING no
// toca perfiles que ya existen.
export default async function run({ log }: DeployTaskContext) {
  let total = 0;
  await forEachTenant(async (db) => {
    const res = await db.execute(sql`
      INSERT INTO customer_tax_profiles (document_type, document_number, legal_name, tax_address, email)
      SELECT DISTINCT ON (buyer_doc_type, buyer_doc_number)
        buyer_doc_type, TRIM(buyer_doc_number), NULLIF(TRIM(buyer_name), ''), NULLIF(TRIM(buyer_address), ''), NULLIF(TRIM(buyer_email), '')
      FROM billing_documents
      WHERE buyer_doc_type IS NOT NULL AND TRIM(buyer_doc_type) <> ''
        AND buyer_doc_number IS NOT NULL AND TRIM(buyer_doc_number) !~ '^0*$'
        AND document_type IN ('factura', 'boleta', 'nota_de_venta')
      ORDER BY buyer_doc_type, buyer_doc_number, created_at DESC
      ON CONFLICT (document_type, document_number) DO NOTHING`);
    total += res.rowCount ?? 0;
  }, log);
  log(`Clientes facturados añadidos desde comprobantes: ${total}`);
}
