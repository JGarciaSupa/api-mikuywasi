# Módulo Almacén (Warehouse)

API multi-tenant para inventarios, kardex, recetas y descarga de venta.

**Base path:** `/api/admin/warehouse`  
**Auth:** `Authorization: Bearer <accessToken>`  
**Tenant:** `?tenantId=<id>` o header `X-Tenant-ID`  
**Rol requerido:** `admin`

Ver también: [`gastropro360_flujos.md`](../../gastropro360_flujos.md) (flujos en español) e [`IMPLEMENTATION_SUMMARY.md`](../../IMPLEMENTATION_SUMMARY.md) (contexto multi-tenant).

---

## Maestros (catálogo)

| Método | Ruta | Descripción |
|--------|------|-------------|
| GET | `/families` | Familias de artículos |
| POST | `/families` | Crear familia |
| GET | `/subfamilies?familyId=` | Subfamilias |
| POST | `/subfamilies` | Crear subfamilia |
| GET | `/areas` | Áreas de almacén |
| POST | `/areas` | Crear área (`isCentral: true` para almacén central) |
| GET | `/suppliers?search=` | Proveedores |
| POST | `/suppliers` | Crear proveedor |
| GET | `/items?search=&subfamilyId=` | Maestro de artículos |
| POST | `/items` | Crear artículo (asigna área central por defecto) |
| GET | `/items/:id` | Detalle con asignaciones por área |
| PUT | `/items/:id` | Editar artículo — exige `almacen.gestionar_insumos` |
| POST | `/items/import` | Importación masiva — exige `almacen.gestionar_insumos` (crear con `POST /items` sigue abierto para el alta al vuelo desde Requerimientos/Traslados) |
| GET | `/areas/:areaId/items?search=` | Artículos asignados al área |
| POST | `/items/:itemId/areas` | Body: `{ "areaId": number }` |

---

## Flujo 1 — Documentos de compra

| Método | Ruta | Descripción |
|--------|------|-------------|
| GET | `/purchase-documents?status=&supplierId=` | Listado |
| GET | `/purchase-documents/:id` | Cabecera + líneas |
| POST | `/purchase-documents` | Crear en `draft` |
| POST | `/purchase-documents/:id/process` | GENERADO → PROCESADO (kardex + PP + lotes) |
| POST | `/purchase-documents/:id/void` | Anular solo si `draft` |

**Ejemplo body POST:**

```json
{
  "documentType": "invoice",
  "series": "F001",
  "sequential": "000123",
  "supplierId": 1,
  "issueDate": "2026-05-20",
  "areaId": 1,
  "lines": [
    {
      "itemId": 10,
      "qty": "5",
      "unitPrice": "12.50",
      "lineTotal": "62.50",
      "taxPct": "18",
      "taxAmount": "11.25"
    }
  ]
}
```

---

## Flujo 2 — Requerimientos

| POST | `/requisitions` | Crear (`draft`) |
| POST | `/requisitions/:id/process` | Despacha del central al subalmacén |

---

## Flujo 3 — Transferencias

| POST | `/stock-transfers` | Crear |
| POST | `/stock-transfers/:id/process` | Mueve entre áreas asignadas |

---

## Flujo 4 — Salidas

| POST | `/stock-exits` | Crear baja/consumo/etc. |
| POST | `/stock-exits/:id/process` | Aplica salida en kardex del área |

---

## Flujo 5 — Porcionamiento

| POST | `/portionings` | Origen + líneas derivadas |
| POST | `/portionings/:id/process` | Merma + `waste_log` |

---

## Flujo 6 — Ajuste de inventario

| POST | `/inventory-adjustments/open` | Abre ajuste (`open`), precarga stock |
| PATCH | `/inventory-adjustments/:id/lines` | Body: `{ "lines": [{ "id", "finalStock" }] }` |
| POST | `/inventory-adjustments/:id/close` | Cierra y aplica diferencias |

---

## Flujos 8–10 — Recetas, descarga, lotes

| GET | `/recipes?productId=` | Listado |
| GET | `/recipes/:id` | Detalle + análisis de costo |
| GET | `/products/:productId/recipe` | Receta activa del plato |
| POST | `/recipes` | Crear receta + ingredientes |
| GET | `/sales-discharge/preview/:orderId` | Simula consumo por receta |
| POST | `/sales-discharge` | `{ "orderId", "areaId" }` |
| POST | `/sales-discharge/:id/process` | Descuenta stock |
| GET | `/batches?expiringOnly=true` | Lotes por vencer |
| POST | `/batches/refresh-statuses` | Job de estados de vencimiento |

**Descarga automática (desde 2026-12-03):** se descuenta al **crear** el pedido y se ajusta sola al editarlo (agregar, quitar, cambiar cantidad, anular ítem, mover ítems) y al cancelarlo, con `syncOrderDischarge`. Lo ya descontado se lee del kardex (`DV-<pedido>`, `DV-ADJ-<pedido>`, `DV-VOID-<pedido>`) y solo se mueve la diferencia. Si falta stock, la venta se descuenta igual (el área queda en negativo) y el pedido devuelve el aviso; compras, traslados, salidas y ajustes nunca dejan negativo.

**Valorización por área (desde 2026-12-04):**
- Cada insumo tiene su costo promedio en cada área. Todas las salidas (venta, traslado, requerimiento, salida, porcionamiento, producción, ajuste) usan el costo del área de origen.
- Traslados y requerimientos entran al destino con ese costo.
- `items.avgPrice` es el promedio general (respaldo).

**Costo de la venta (desde 2026-12-04):** la descarga sale al costo promedio del área de donde descuenta (si el área no tiene saldo, el costo del insumo). El costo de receta usa el área de producción de la sucursal. `GET /sales-discharge` devuelve además `orderCode` (número del pedido) y `orderTotal` (importe de venta).

**Permisos:** crear, editar, procesar o anular documentos exige el permiso de su pantalla (`almacen.compras`, `requerimientos`, `traslados`, `salidas`, `porcionamientos`, `ajustes_inventario`, `recetas`, `descargas_venta`, `configuracion`; refrescar lotes: `almacen.kardex`). Las lecturas y los maestros no cambian.

---

## Anular documentos procesados (desde 2026-12-03)

`POST …/:id/void` en compras, requerimientos, traslados, salidas y porcionamientos, y `POST /inventory-adjustments/:id/void` en ajustes cerrados.

- **Cómo anula:** si el documento ya movió stock, registra el movimiento inverso en el kardex. Los movimientos de la anulación usan el tipo `anulacion_<doc>` y el número `ANUL-<número>`.
- **Cuándo se rechaza (400):** si un insumo que ingresó ya se usó, con el mensaje `No se puede anular: "<insumo>" ya se usó…`.
- **Origen:** cada movimiento guarda `source_type`/`source_id`.
- **Kardex unificado:** la vista `stock_ledger` une los dos kardex para consultas y reportes.
- **Compras en otra moneda:** entran en soles con su tipo de cambio.
- **Costo de receta:** convierte la unidad de receta a la de kardex (200 g a S/ 50 el kg = S/ 10) y aplica el rendimiento. Cada línea trae `lineCost`.

## Reposición, producción, cierres y reportes (desde 2026-12-03)

**Reposición**

| Método | Ruta | Permiso | Descripción |
|---|---|---|---|
| GET | `/reorder-suggestions?branchId=&areaId=&all=true` | — | Insumos bajo su punto de reorden, comparado contra el proyectado (stock + en camino) |
| PUT | `/items/:itemId/areas/:areaId/reorder` | `gestionar_insumos` | `{ reorderLevel, reorderQty }` (null = usar el mínimo del insumo) |
| POST | `/reorder-suggestions/requisition` | `requerimientos` | `{ branchId, areaId, lines? }`: crea un requerimiento en borrador al central |

**Producción**

| Método | Ruta | Permiso | Descripción |
|---|---|---|---|
| POST | `/recipes/:id/produce` | `recetas` | `{ branchId, areaId, batches }`: receta de producción → consume los insumos y da de alta el producido al costo real |
| GET | `/productions?recipeId=` | — | Producciones registradas |
| POST | `/productions/:id/void` | `recetas` | Anula con movimiento inverso |

**Cierres y costos**

| Método | Ruta | Permiso | Descripción |
|---|---|---|---|
| GET | `/periods` | — | Meses cerrados |
| GET | `/periods/:id/balances` | — | Saldos guardados de un cierre |
| POST | `/periods/close` | `configuracion` | `{ period: "AAAA-MM" }` |
| POST | `/periods/reopen-last` | `configuracion` | Reabre el último mes cerrado |
| POST | `/items/recalculate-costs?apply=true` | `configuracion` | Recalcula el costo promedio desde el kardex (sin `apply`: vista previa) |

**Reportes estilo ERPNext** (`almacen.kardex`, desde 2026-12-04):

| Ruta | Equivalente en ERPNext | Parámetros |
|---|---|---|
| `GET /reports/summary` | Tarjetas del workspace | — |
| `GET /reports/stock-balance` | Stock Balance | `from`, `to` |
| `GET /reports/stock-ageing` | Stock Ageing | `date`, `ranges=30,60,90` |
| `GET /reports/stock-analytics` | Stock Analytics | `from`, `to`, `period=month\|week`, `measure=qty\|value` |
| `GET /reports/recommended-reorder` | Itemwise Recommended Reorder Level | `leadDays`, `safetyDays`, `lookbackDays` |
| `POST /reports/recommended-reorder/apply` | (permiso `gestionar_insumos`) | `{ itemIds? }` |
| `GET /reports/purchases` | Purchase Analytics / Item-wise Purchase History | `from`, `to`, `groupBy=supplier\|item` |
| `GET /reports/pending` | Requested Items to Order and Receive | — |
| `GET /reports/balance-audit` | Incorrect Balance Qty | — |

Todos aceptan `areaId` y `branchId` opcionales.

**Reportes** (`almacen.kardex`): `GET /reports/{stock-valued?date=|theoretical-vs-real?from=&to=|waste?from=&to=|expiring?days=|possible-portions?branchId=|rotation?from=&to=}`, todos con `areaId` opcional.

**Reglas**
- Con un ajuste de inventario abierto en un área, solo se admiten ventas y el propio ajuste.
- Al cerrar el ajuste, las líneas contadas se ajustan contra el stock actual.
- Un mes cerrado no acepta compras con fecha de ingreso en él ni la anulación de documentos procesados en él.
- Porcionamiento: usado = equivalente × porciones; la merma va al costo de la porción.
- Lotes: salida FEFO.

## Órdenes de compra, unidades enteras, vencidos y reposición automática (desde 2026-12-03, migración 0115)

| Método | Ruta | Permiso | Descripción |
|---|---|---|---|
| GET | `/purchase-orders?branchId=&status=` | — | Órdenes de compra (`OC-<id>`) |
| GET | `/purchase-orders/:id` | — | Detalle con pedido, recibido y pendiente por línea |
| POST | `/purchase-orders` | `compras` | `{ branchId, supplierId, areaId, expectedDate?, lines:[{itemId,qty,unitPrice}] }` → borrador |
| POST | `/purchase-orders/:id/approve` | `compras` | Borrador → aprobada |
| POST | `/purchase-orders/:id/receive` | `compras` | `{ documentType, series, sequential, issueDate, lines?:[{orderLineId,qty}] }` → documento de compra en borrador ligado a la orden |
| POST | `/purchase-orders/:id/cancel` | `compras` | Sin recepciones: cancela. Con recepciones parciales: cierra |
| POST | `/reorder-suggestions/purchase-order` | `compras` | `{ branchId, areaId (central), supplierId }`: orden sugerida con el último precio |
| POST | `/batches/write-off-expired` | `salidas` | `{ branchId, areaId }`: salida "Baja de vencidos" con los lotes vencidos |

**Recepción**
- Al procesar el documento de compra se suma lo recibido a la orden.
- Si supera lo pedido más la tolerancia `over_receipt_allowance_pct` (parámetro, 5 % por defecto), se rechaza.
- Anular el documento descuenta lo recibido.

**Unidades enteras:** `measurement_units.mustBeWhole` rechaza cantidades con decimales en compras, órdenes, requerimientos, traslados, salidas y porciones.

**Reposición automática:** con el parámetro `auto_reorder = true`, cada día a las 6:00 (Lima) se crea en borrador el requerimiento sugerido de cada área bajo su punto de reorden (uno por área y día). Variable de entorno para apagarlo: `WAREHOUSE_DAILY_JOB=false`.

**Inventario físico**
- Solo se ajustan las líneas contadas (`counted`); la pantalla envía solo las que se editaron.
- No puede haber dos conteos abiertos en la misma área.

## Consultas

| GET | `/kardex/area/:areaId?itemId=&limit=` | Kardex central o por área |
| GET | `/stock-snapshot?areaId=` | Pivot stock por área |
| GET | `/waste-log?areaId=&from=&to=` | Reporte de mermas |
| GET | `/settings` | Parámetros del sistema |
| PUT | `/settings/:key` | Body: `{ "value": "18" }` |

Claves por defecto (`system_settings`): `igv_percentage`, `default_currency`, `costing_method`, `active_period`, `stock_alert_days` (equivalentes ES: `igv_porcentaje`, `moneda_defecto`, etc. en el manual).

---

## Respuesta estándar

```json
{
  "success": true,
  "data": { },
  "message": "opcional"
}
```

Errores: `{ "success": false, "message": "..." }` con HTTP 400/404/500.
