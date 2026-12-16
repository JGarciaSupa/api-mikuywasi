import { sql } from 'drizzle-orm';
import type { DeployTaskContext } from '../deploy/types';
import { forEachTenant } from '../deploy/tenants';
import { masterDb } from '../db';

// El permiso caja.ver_contabilidad se mostraba como "Ver contabilidad" y se confundía con temas
// contables. En realidad decide si el cajero ve los montos del turno (fondo, ventas, efectivo,
// movimientos y arqueo); sin él trabaja a ciegas. Solo cambia el nombre visible: el código no cambia.
// Idempotente: vuelve a poner el mismo nombre en el catálogo master y en la copia de cada tenant.
const CODE = 'caja.ver_contabilidad';
const NAME = 'Ver montos de caja';
const DESCRIPTION = 'Ver fondo, ventas, efectivo, movimientos y arqueo del turno. Sin este permiso el cajero trabaja sin ver montos (a ciegas).';

export default async function run({ log }: DeployTaskContext) {
  await masterDb.execute(sql`UPDATE sub_actions SET name = ${NAME}, description = ${DESCRIPTION} WHERE code = ${CODE}`);
  log(`Master: ${CODE} → "${NAME}"`);
  await forEachTenant(async (db) => {
    await db.execute(sql`UPDATE permissions_catalog SET sub_action_name = ${NAME} WHERE sub_action_code = ${CODE}`);
  }, log);
}
