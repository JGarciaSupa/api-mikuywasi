import { PhotonImage } from '@cf-wasm/photon';
import { getImageUrl } from '../../../../utils/r2';

/**
 * Logo del negocio listo para el PDF del comprobante.
 *
 * El logo se sube en Configuración → "Logo del Negocio" y R2 lo guarda en WebP, pero el PDF del
 * admin (@react-pdf) solo admite PNG/JPG y el bucket no responde CORS, así que el navegador no
 * puede leerlo ni convertirlo. Aquí se descarga y se entrega como data URL PNG.
 *
 * Las claves de R2 son únicas (UUID): un cambio de logo genera otra clave, por eso se cachea en
 * memoria. Si algo falla, devuelve null y el comprobante sale sin logo, como antes.
 */

const MAX_CACHE = 100;
const FETCH_TIMEOUT_MS = 5000;
const cache = new Map<string, string>();

export async function getDocumentLogoDataUrl(keyOrUrl: string | null | undefined): Promise<string | null> {
  const url = getImageUrl(keyOrUrl);
  if (!url) return null;
  if (cache.has(url)) return cache.get(url)!;

  let dataUrl: string | null = null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.ok) {
      const image = PhotonImage.new_from_byteslice(new Uint8Array(await res.arrayBuffer()));
      try {
        dataUrl = `data:image/png;base64,${Buffer.from(image.get_bytes()).toString('base64')}`;
      } finally {
        image.free();
      }
    }
  } catch {
    dataUrl = null;
  }

  // Solo se cachea lo que salió bien: un fallo puntual de red se reintenta en la próxima impresión
  if (dataUrl) {
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!);
    cache.set(url, dataUrl);
  }
  return dataUrl;
}
