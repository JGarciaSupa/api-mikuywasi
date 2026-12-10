/**
 * Tipo de cambio oficial SUNAT (USD → PEN).
 * Fuente principal: Facturacion-API (`RUC_API_URL` /api/tipo-cambio), que guarda el histórico.
 * Respaldo: el TXT público de SUNAT del día, si Facturacion-API no responde o aún no tiene el endpoint.
 */

export interface SunatExchangeRate {
  fecha: string;
  fechaPublicacion: string;
  compra: number;
  venta: number;
  exacto: boolean;
  fuente: string;
}

const SUNAT_TXT_URL = 'https://www.sunat.gob.pe/a/txt/tipoCambio.txt';
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: SunatExchangeRate }>();

const limaToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

async function fromFacturacionApi(fecha: string): Promise<SunatExchangeRate | null> {
  const base = (process.env.RUC_API_URL ?? 'https://facturacion-api.lobitoconsulting.es').replace(/\/api$/, '');
  try {
    const res = await fetch(`${base}/api/tipo-cambio?fecha=${fecha}`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { success?: boolean; data?: SunatExchangeRate };
    if (!body.success || !body.data || !(body.data.venta > 0)) return null;
    return body.data;
  } catch {
    return null;
  }
}

async function fromSunatTxt(fecha: string): Promise<SunatExchangeRate | null> {
  try {
    const res = await fetch(SUNAT_TXT_URL, { signal: AbortSignal.timeout(8_000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const m = (await res.text()).trim().match(/^(\d{2})\/(\d{2})\/(\d{4})\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)/);
    if (!m) return null;
    const compra = Number(m[4]);
    const venta = Number(m[5]);
    if (!(compra > 1 && compra < 10 && venta > 1 && venta < 10)) return null;
    const fechaPublicacion = `${m[3]}-${m[2]}-${m[1]}`;
    // El TXT solo trae el último publicado: sirve para hoy, no para fechas pasadas
    if (fechaPublicacion > fecha) return null;
    return { fecha, fechaPublicacion, compra, venta, exacto: fechaPublicacion === fecha, fuente: 'SUNAT' };
  } catch {
    return null;
  }
}

/** Tipo de cambio SUNAT de una fecha (YYYY-MM-DD; por defecto hoy en Lima). Null si no está disponible. */
export async function getSunatExchangeRate(fecha?: string): Promise<SunatExchangeRate | null> {
  const target = fecha ?? limaToday();
  const hit = cache.get(target);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const value = (await fromFacturacionApi(target)) ?? (target === limaToday() ? await fromSunatTxt(target) : null);
  if (value) cache.set(target, { at: Date.now(), value });
  return value;
}
