# Facturación — Comprobante para PDF/ticket

> Documento parcial: por ahora solo describe el endpoint `/receipt`. El resto de
> rutas de facturación está en `src/core/tenant/routes/admin/documents/billing/index.ts`.

## GET `/api/billing/documents` — filtro por turno

`sessionId` (opcional): comprobantes cobrados en ese turno (misma regla que la columna "Turno": turno del primer ingreso en caja del pedido/cuenta, o `orders.collected_session_id`).

## GET `/api/billing/documents/:id/receipt`

Datos enriquecidos para generar en el frontend el PDF A4 (`ComprobantePDF`) y el ticket térmico.

- **Auth:** `authMiddleware` (sin permiso específico).
- **Tenant:** cabecera `X-Tenant-Slug`.

### Respuesta `200`

```jsonc
{
  "success": true,
  "data": {
    "document": { /* fila de billing_documents (incluye emisorRuc, emisorName, emisorAddress) */ },
    "lines": [ /* billing_document_lines + taxes (desglose por impuesto) */ ],
    // Nota de venta: si la línea no trae alternativesDesc, se completa con los extras del ítem agrupados
    // como en la comanda ("Presentación: Cono · Salsa: Fudge"). Boleta/factura: tal cual se guardó (= XML).
    // Solo nota de venta del pedido completo: productos en cortesía (precio 0, no forman parte del total).
    // En boleta/factura va [] (la representación impresa debe coincidir con el XML de SUNAT).
    "courtesyLines": [ { "quantity": 1, "productName": "…", "shortName": null, "notes": null, "courtesyAmount": "48.00", "courtesyMotivo": "…" } ],
    "taxBreakdown": [ /* totales por impuesto */ ],
    "emisor": { "ruc": "20123456789", "name": "RAZÓN SOCIAL", "address": "…", "logoUrl": "data:image/png;base64,…" | null },
    "branch": { "name": "…", "phone": null, "email": null, "address": "…" },
    "paymentSummary": { "paymentMethod": "…", "retentionPercentage": "0.00", "retentionAmount": "0.00", "chargedTotal": "100.00" } | null,
    "meta": { /* fechas, moneda, servicio, etiqueta del doc. del comprador */ }
  }
}
```

### Emisor (snapshot)

Desde la migración tenant `0085_add_emisor_snapshot_to_billing_documents`:

1. Si el documento tiene `emisor_ruc`, el `emisor` sale de las columnas `emisor_*` del documento
   (sin llamar al facturador). El logo sigue saliendo de `brands.logo`.
2. Si no lo tiene, se resuelve en vivo desde el facturador (empresa SUNAT de la sucursal) y,
   **si devuelve RUC**, se guarda en `emisor_ruc`, `emisor_name` y `emisor_address`. Desde entonces el PDF de ese
   comprobante no depende del facturador ni cambia si la empresa se edita.
3. Si el facturador no responde y no hay snapshot, `emisor` llega con campos vacíos (comportamiento anterior)
   y no se guarda nada.

**Logo:** es el "Logo del Negocio" de Configuración (`brands.logo` de la primera marca). R2 lo guarda en WebP y el
bucket no responde CORS, así que `emisor.logoUrl` llega como **data URL PNG** ya convertido por la API
(`services/shared/document-logo.service.ts`, en caché por clave). Sin logo o si la descarga falla: `null`.

# Facturación — Empresa del facturador por sucursal

## GET / POST `/api/branches/:id/facturacion`

`POST` crea o actualiza la empresa emisora de la sucursal en el facturador (Facturador-Greenter) y guarda
`facturadorEmpresaId`/`fiscalId` en la sucursal. El body se reenvía tal cual al facturador.

| Campo | Requerido | Nota |
|---|---|---|
| `ruc`, `razon_social`, `direccion`, `usuario_sol`, `clave_sol`, `ambiente` | sí | `ambiente`: `beta` \| `produccion` |
| `certificado`, `certificado_password`, `logo`, `plan`, `client_id`, `client_secret` | no | |
| `ubigeo` | no | 6 dígitos INEI del domicilio fiscal. Si no es de 6 dígitos el facturador responde 400 |
| `departamento`, `provincia`, `distrito`, `urbanizacion` | no | Domicilio fiscal para el XML (`cac:RegistrationAddress`). Si faltan, el facturador usa Lima por defecto |

`GET` devuelve la empresa con `ubigeo`, `department`, `province`, `district`, `urbanization` (o `null`).

## ICBPER en la emisión
Si alguna línea lleva ICBPER, el payload al facturador incluye `totales.icbper` (suma de las líneas) además del
ICBPER por línea, en facturas, boletas y notas de crédito.

## IGV de la sucursal y recargo al consumo
- **IGV**: `impuesto_1` de `branches.taxes` (18 % general o 10.5 % MYPE restaurante en 2026). SUNAT rechaza (3462)
  un comprobante con tasas de IGV distintas entre líneas, por eso la tasa es de la sucursal. Un producto con
  `impuesto_1` apagado (override por canal) se declara **exonerado** (afectación `20`).
- **Recargo al consumo**: clave `recargo_consumo` en `branches.taxes` (porcentaje editable, inactivo por defecto).
  Está incluido en el precio y se desglosa "hacia abajo" junto al IGV sobre el valor neto
  (ej. 25.00 con IGV 10.5 % y recargo 3 % → valor 22.03, IGV 2.31, recargo 0.66). Cada producto puede apagarlo.
  Al activarlo en la sucursal se aplica a todos los productos que no lo tengan apagado.
- **Envío a SUNAT** (`services/admin/documents/sunat-payload.ts`): el recargo no es tributo. Se resta de
  `total_impuestos`/`subtotal`, va en `totales.otros_cargos` y, en factura/boleta, como `cargos[]` con
  `motivo: '46'` (catálogo 53). En notas de crédito solo `otros_cargos` (Greenter no admite cargos en notas).

## Pago pendiente ("cliente no pagó")

Marca **interna** para ventas que el cliente pagará otro día por acuerdo con el dueño. No cambia SUNAT (el comprobante va al contado) ni la caja (el cobro se registró al vender). Requiere:

- Sucursal con `allowPendingPayment = true` (`PATCH /branches/:id`, Parámetros). Apagado por defecto.
- Permiso `facturacion.pago_pendiente` (`rol_admin` siempre pasa).
- Opcional por sucursal: `pendingPaymentRequiresCustomer = true` (migración `0092`) exige asociar un cliente frecuente.

**Emitir con la marca** — `POST /billing/documents` acepta además:

```json
{ "paymentPending": true, "paymentPendingNote": "Paga el viernes", "paymentPendingCustomerId": 15 }
```

Solo para el pedido completo (no con `splitId`). Sin permiso → 403; sucursal sin la opción → 422. `paymentPendingCustomerId` (opcional) debe ser un cliente activo; se guarda en `orders.customer_id` dentro de la misma transacción del documento, junto con `customer_name` (nombre del cliente) y `customer_phone` (su teléfono principal, solo si el pedido no tenía uno). Si la sucursal exige cliente y no llega ni el pedido ya tiene uno → 422. El panel valida lo mismo **antes de cobrar**, porque el comprobante se emite después del cobro.

**Listado** — `GET /billing/documents?paymentPending=true` devuelve solo los pendientes sin cobrar y no anulados. Toda respuesta del listado incluye `pendingPayments: { count, total }` de la sucursal filtrada. Cada documento trae `paymentPending`, `paymentPendingNote`, `paymentCollectedAt`, `paymentCollectedBy`, `paymentCollectedMethod` y `paymentCollectedReference`.

**Turno del cobro** — cada documento del listado trae además `sessionCode` (código del turno de caja donde se cobró, ej. `260000012`) y `sessionStatus` (`open` | `closed`), o `null` en ambos si la venta no quedó ligada a un turno. Se calcula con la misma regla que el cambio de forma de pago (`getOrderPaymentSession`): el turno del primer ingreso en caja del pedido/cuenta (`splitId`), sin contar las correcciones `cambio_forma_pago`; si no hay, `orders.collected_session_id`. Con `sessionStatus = closed`, cambiar la forma de pago pide contraseña de supervisor.

**Marcar como cobrado** — `PATCH /billing/documents/:id/collected` (permiso `facturacion.pago_pendiente`). Body opcional (retrocompatible): `{ "paymentMethodId": 3, "reference": "004512" }`. Guarda `paymentCollectedAt`, `paymentCollectedBy` y, si se envía, la forma de pago real (`paymentCollectedMethodId`, snapshot `paymentCollectedMethod`) y su REF (máx. 50). El método debe estar activo y ser de la sucursal del comprobante. Es **informativo**: no toca SUNAT ni la caja. 422 si el documento no tiene pago pendiente, ya fue cobrado o está anulado.

**Consumo por cliente** — `GET /customers/:id/history?page=&limit=&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD`. Requiere `facturacion.ver_documentos` **o** `administracion.configuracion` (403 si no). Devuelve `summary { orders, consumed, lastVisit, pendingCount, pendingTotal }`, `data` (pedidos no anulados del cliente en todas las sucursales, con sus comprobantes vigentes) y `pagination`.

## Anulación de comprobantes y auditoría

`POST /api/billing/documents/:id/void` — cuerpo `{ reason, cancelOrder?, password? }` (sin cambios de contrato).

- Sin `cancelOrder`, el pedido se reactiva para volver a cobrarse: pedido completo → `unpaid` y activo; **cuenta dividida** → la cuenta vuelve a `unpaid`, el pago del pedido se recalcula (`unpaid`/`review_pending`) y, si el pedido estaba `completed`, vuelve a `confirmed` (mesa) o `ready_for_pickup` con la mesa ocupada.
- `reason` es texto: el admin lo arma con un motivo del catálogo `reasons` de tipo `document_void` (o «Otro» libre) más un detalle opcional.
- Al anular se guarda `billing_documents.voided_by` (nombre del usuario que anuló, migración `0093`), junto a `voided_at` y `voided_reason`. Los listados (`GET /api/billing/documents`) y el detalle del pedido lo devuelven como `voidedBy` (`null` en anulaciones anteriores a la migración).
- Auditoría: la anulación queda en `audit_log` con `operation = 'VOID'`, módulo `facturacion`, usuario e IP. El middleware de auditoría registra además como `VOID` cualquier mutación cuya ruta termine en `/void`, `/cancel` o `/annul` (pedidos, ítems y documentos de almacén), para poder filtrar todas las anulaciones.

## Motivos de cambio de forma de pago

El catálogo `reasons` admite el tipo `payment_change` («Cambio de forma de pago»). El admin lo usa en «Cambiar forma de pago»; a la API sigue llegando `reason` como texto.

## GET `/api/billing/reports/sales-register`

Registro de ventas e ingresos de una sucursal. El admin lo descarga en Excel desde Reportes de facturación.

- **Auth:** `authMiddleware` + `facturacion.ver_registro_ventas` (`hasPermissionLive`). `rol_admin` pasa, como en el resto de la API. Sin el permiso: `403` `{ success: false, message: "No tienes permiso para el registro de ventas" }`.
- **Tenant:** cabecera `X-Tenant-Slug`.
- **Query obligatoria:** `branchId` (numérico), `startDate`, `endDate` (fechas válidas; `startDate` no puede ser mayor que `endDate`). Si faltan o son inválidas: `400`.
- Si se envían, también se validan `documentType`, `sunatStatus`, `seriesId` y `granularity`, pero este reporte no filtra por ellos.

Entran comprobantes con `status = issued` de tipo factura (`01`), boleta (`03`), nota de venta (`00`) y nota de crédito (`07`). Los anulados y los borradores no entran. La nota de crédito va en negativo. Tope de 20 000 filas; si hay más, `truncated` es `true` y se devuelven las primeras 20 000, ordenadas por fecha, serie y número.

El desglose sale del `taxSnapshot` de cada ítem, el mismo criterio que el comprobante SUNAT. Base gravada e IGV cuando la afectación no es `20`; exonerada cuando es `20`. ICBPER y el recargo al consumo van en `icbper` y `otherCharges`. Inafecta, ISC y valor de exportación quedan en `0`. Si la línea no tiene snapshot, el impuesto del documento se trata como IGV cuando hay tasa o monto, y si no, la base va a exonerada.

Fechas en `America/Lima`, formato `YYYY-MM-DD`. `paymentDate` es la fecha de cobro y, si no hay, la de emisión. `exchangeRate` es la venta o el oficial USD→PEN de esa fecha en la sucursal; si no existe, `null`. El emisor sale de `fiscalId` / `fiscalName` de la sucursal y, si faltan, del snapshot del comprobante. `tradeName` es el nombre de la sucursal. El documento del cliente se traduce a código SUNAT: RUC `6`, DNI `1`, CE `4`, pasaporte `7`, otro `0`.

### Respuesta `200`

```jsonc
{
  "success": true,
  "data": {
    "ruc": "20123456789",
    "legalName": "RAZÓN SOCIAL",
    "tradeName": "Sucursal",
    "truncated": false,
    "rows": [
      {
        "correlativo": 1,
        "issuedDate": "2026-11-01",
        "weekday": "dom.",
        "paymentDate": "2026-11-01",
        "sunatType": "03",
        "series": "B001",
        "number": 12,
        "buyerDocType": "1",
        "buyerDocNumber": "12345678",
        "buyerName": "CLIENTE",
        "currency": "PEN",
        "exchangeRate": null,
        "exportValue": 0,
        "taxableBase": 100,
        "exempt": 0,
        "unaffected": 0,
        "isc": 0,
        "igv": 18,
        "icbper": 0,
        "otherCharges": 0,
        "total": 118,
        "refDate": null,
        "refType": null,
        "refSeries": null,
        "refNumber": null
      }
    ],
    "totals": { /* misma forma que una fila, sin datos del comprobante; suma de rows */ }
  }
}
```

Los importes van como número con dos decimales. En una nota de crédito, `refDate`, `refType`, `refSeries` y `refNumber` apuntan al comprobante referenciado. El permiso no se asigna a ningún rol base: gerencia lo marca en Roles y permisos.

## Series por caja: regla SUNAT (2026-12-02 · endurecida 2026-12-05)

`POST /billing/series/registers/:registerId/document` (crear o editar la serie de una caja) valida, cuando `isActiveFacturacion` es `true`:
- Boleta (`03`): `^B[A-Z0-9]{3}$` (ej. B001). Factura (`01`): `^F[A-Z0-9]{3}$` (ej. F001). Nota de Crédito (`07`): `^[FB][A-Z0-9]{3}$` (ej. FC01, BC01).
- Las series con `E` (E001, EB01) son del portal SOL de SUNAT y las numéricas (0001, 0010) de comprobantes en papel/contingencia: SUNAT las rechaza en emisión electrónica. Solo se aceptan si la serie no se envía a SUNAT.
- Al editar con `isActiveFacturacion = true` se exige siempre el formato electrónico SUNAT. Si se cambia el código de serie (p. ej. de `0010` a `B010`), `initialCorrelative` se aplica validando contra los documentos emitidos bajo el nuevo código de serie destino.
- Al emitir (`POST /billing/documents`), se valida la serie electrónica **antes de consumir correlativo** (responde `422` si la caja conserva una serie heredada inválida).
- Reenvío y corrección: `POST /billing/documents/:id/retry` exige `facturacion.emitir` y `PUT /billing/documents/:id/correct` exige `facturacion.anular` + validación Zod + registro en `audit_log`; ambos rechazan (`422`) documentos con serie electrónica inválida o con rechazo definitivo de SUNAT (`[CDR_RECHAZO]` / códigos `2000–3999`), ya que SUNAT exige anular y emitir un número nuevo.

## Validación pre-cobro (`POST /billing/preflight`) y cuentas divididas (2026-12-05)

- `POST /billing/preflight` (requiere `facturacion.emitir`, body validado con Zod: `orderId`, `splitId?`, `documentType`, `buyerDocType?`, `buyerDocNumber?`, `buyerName?`, `paymentPending?`, `paymentPendingCustomerId?`): ejecuta las mismas validaciones de negocio que `POST /billing/documents` **sin exigir `paymentStatus = 'paid'` ni consumir correlativo**. Verifica:
  - Pedido existente y no cancelado, sin mezcla entre cobro completo y `order_splits`.
  - Ausencia de documento activo duplicado e ítems (o monto de cuenta) facturables.
  - Datos de comprador y reglas de pago pendiente (si `paymentPending = true`, requiere `facturacion.pago_pendiente`).
  - Turno de caja abierto, serie activa asignada, formato de serie electrónica SUNAT (`validateElectronicSeries`) y configuración local del emisor/Facturador (`resolveFacturadorConfig`) cuando `isActiveFacturacion = true`.
  - Una sola tasa de IGV entre las líneas gravadas (SUNAT 3462) cuando `isActiveFacturacion = true` y el documento es boleta o factura.
    Ocurre si la sucursal cambia su tasa con pedidos abiertos: cada producto conserva la tasa con la que se pidió. Responde `422` con los
    productos de cada tasa; se resuelve dividiendo la cuenta por productos. `POST /billing/documents` aplica la misma regla antes de consumir correlativo.
  - Si alguna regla falla responde `422`/`409`/`404`, permitiendo al POS frenar antes de marcar el pedido o cuenta como pagado.
- `POST /billing/documents` rechaza (`422`) la emisión de un comprobante de pedido completo (`splitId == null`) cuando el pedido tiene cuentas divididas (`order_splits`), y `PATCH /orders/:id/payment-status` / `PATCH /waiter/orders/:id/payment-status` bloquean (`422`) el cobro completo de pedidos divididos.
- `syncOrderPaymentStatus` solo cierra el pedido (`paid` + `completed` + mesa `dirty`) cuando todas las cuentas están pagadas, la suma cubre el total (tolerancia `0.05`) y, en modo `by_item`, no quedan ítems facturables sin asignar. Mientras quede saldo o ítems sin asignar, el pedido permanece en `review_pending`.
- `GET /orders/:id` incluye de forma aditiva `splits` (con documento activo vinculado por cuenta), campos `splitId`/`sunatStatus`/`sunatMessage`/`voided*` en `billingDocuments` y `billingSummary` (`orderTotal`, `paidTotal`, `billedTotal`, `unbilledPaidAmount`, `hasMissingReceipt`, `paidSplitsWithoutDocCount`). `GET /orders` agrega `hasMissingReceipt` y `billedTotal`.

## Conciliación SUNAT bajo demanda (Fase A + B1, preparada para B2–B4 · 2026-12-05)

- `POST /billing/documents/:id/consult-sunat` (requiere `facturacion.emitir`): consulta directamente en SUNAT Producción mediante `POST /api/v1/comprobantes/consultar-sunat` del Facturador:
  - Facturas (`01`) y Notas de Crédito (`07`): `ConsultCdrService::getStatusCdr` (SOAP con la misma Clave SOL); si SUNAT confirma aceptación, descarga y guarda el CDR ZIP, actualiza `billing_documents` a `ACEPTADO` (incluyendo backfill de `facturador_comprobante_id`/`xml_hash`/`xml_filename` si quedaron `NULL` por timeout) y sincroniza `voided_sunat_status` en el documento padre si es una NC de anulación.
  - Boletas (`03`): API REST Consulta de Validez CPE de SUNAT (requiere `validez_client_id`/`validez_client_secret` opcionales en la empresa, separados de GRE); si `estadoCp = 1` con fecha y monto exactos, marca `ACEPTADO` sin duplicar venta.
  - En ambiente `beta` responde limpiamente `outcome: 'unsupported'` sin error.
- `POST /billing/documents/:id/retry`: antes de reenviar (`sendBill`), consulta automáticamente en SUNAT Producción para evitar duplicar ventas o provocar código `1033`; además valida el plazo legal SUNAT (`3` días Facturas/NC, `7` días Boletas) antes de reenviar cuando SUNAT confirma que el documento no existe.
- `POST /billing/documents/reconcile-pending` (requiere `facturacion.emitir`, body `{ branchId?, limit? }`): concilia en lote los comprobantes pendientes recuperables del tenant actual con concurrencia acotada (`2`), lock por documento y circuit breaker tras `3` fallos consecutivos de red/timeout. La lógica vive desacoplada en `sunat-reconcile.service.ts` con el hook `enqueueSunatReconcile` (`no-op` en B1) listo para conectar B2–B4 sin tocar `billing.service.ts`.


## Clientes facturados (`/api/tax-profiles`)
- Al emitir o corregir un comprobante con documento identificable (no `00000000`), la API guarda el cliente en
  `customer_tax_profiles` aunque el cajero haya escrito los datos a mano. Nunca pisa datos guardados: solo
  completa los vacíos. La tarea de despliegue `0007_clientes_facturados_desde_comprobantes` completa el
  directorio con los comprobantes ya emitidos.
- `PATCH /api/tax-profiles/:id` — edita `legalName`, `taxAddress`, `email`, `phone` (el documento no cambia).
  Los comprobantes ya emitidos no cambian (guardan su propia copia del comprador).
