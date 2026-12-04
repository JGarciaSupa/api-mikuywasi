# Almacén: principios, estado real y hoja de ruta

Referencia obligatoria antes de tocar `services/admin/warehouse/*`, la descarga por venta o cualquier flujo que mueva stock. Viene del análisis de 2026-12-03: nuestro código comparado con el módulo Stock de ERPNext (rama develop, doctypes y reportes leídos en la fuente).

## Principios (inspirados en ERPNext, adaptados a restaurante)

1. **Kardex inmutable.** Cada movimiento es una fila nueva con el saldo y el costo después del movimiento y el documento de origen. Nada se borra ni se edita: para anular se registra el **movimiento inverso**. En ERPNext es la Stock Ledger Entry (`qty_after_transaction`, `valuation_rate`, `stock_value_difference`, `voucher_type/no`).
2. **Solo el documento procesado mueve stock.** Los documentos pasan por borrador → procesado → anulado. Ningún borrador toca el kardex.
3. **Tabla de saldos.** `stock_snapshot` cumple el rol del Bin de ERPNext. Pendiente: agregarle el proyectado (real + pedido + solicitado) para el punto de reorden.
4. **Unidades.** Hay una unidad de kardex y una unidad de compra/receta con su factor de conversión. La conversión se hace en **un solo lugar**: hoy está duplicada con dos criterios (ver "Estado real").
5. **Costo por promedio ponderado móvil.** Las salidas salen al promedio vigente. Si se registra un movimiento con fecha pasada, el costo se recalcula en segundo plano, nunca en la petición.
6. **Stock negativo solo en ventas.** La venta ya ocurrió: se descuenta igual (`allowNegative`) y se avisa. Compras, traslados, salidas y ajustes nunca dejan saldo negativo.
7. **Lo que no aplica a un restaurante:** ubicaciones (putaway), pick list, números de serie, subcontratación e inspección formal. No los propongas sin un pedido explícito.

## Estado real (verificado 2026-12-03)

- **Hay dos kardex:**
  - `main_ledger`: áreas de almacenes centrales.
  - `area_ledger`: el resto de áreas. No tiene `exit_price`.
  - Ambos se ordenan por `id` y `recorded_at = now()`. La fecha del documento no ordena nada.
- **Costo:**
  - *(Corregido en Fase 1: promedio en áreas no centrales, tipo de cambio, costo de receta con conversión, conversión única, anulación de documentos procesados.)*
- **Funciones a medias:**
  - `items.min_stock` existe pero nada lo usa.
  - `system_settings.costing_method` y `active_period` no se leen.
  - Las recetas `production` no se ejecutan.
  - Porcionamiento: calcula la merma mezclando peso con número de porciones (`equivalent` no se usa) y lee con `db` en lugar de `tx`.
  - Lotes: estados con POST manual (`/batches/refresh-statuses`), sin cron; un lote vencido sigue contando.
- **Requerimientos:** el área central se elige con `limit(1)` sobre cualquier almacén `isCentral` (arbitrario si hay varios).
- **Sucursal:**
  - `branchId` llega por query o body y no se valida contra el usuario.
  - `/stock-snapshot` sin `areaId` devuelve todas las sucursales. El admin siempre manda `areaId`.
- **Admin:** la sección Almacén del sidebar está comentada. Lotes y mermas no tienen pantalla.

## Kardex con origen y anulaciones (desde 2026-12-03)

- **Origen de cada movimiento.** `applyStockEntry` / `applyStockExit` reciben `sourceType` + `sourceId` y los guardan:

  | Documento | `sourceType` |
  |---|---|
  | Compra | `purchase` |
  | Requerimiento | `requisition` |
  | Traslado | `transfer` |
  | Salida | `exit` |
  | Porcionamiento | `portioning` |
  | Ajuste | `adjustment` |
  | Pedido | `order` |

  Un movimiento nuevo **siempre** lleva su origen. La anulación usa `<tipo>_void`.
- **`reverseSourceMovements(tx, …)`:** registra el contrario de cada movimiento del documento.
  - Un ingreso se revierte con una salida sin negativo; si el insumo ya se usó, se rechaza y nombra el insumo.
  - Una salida se revierte con un ingreso al costo con que salió.
  - Anular un ingreso deshace su efecto en el costo promedio (`revertEntry`).
  - Para movimientos anteriores a 0112 busca por tipo, número y hora de proceso (`legacy`).
- **Compra anulada:** sus lotes quedan `voided` y se borra su fila del historial de precios.
- **Porcionamiento anulado:** se borra su merma (`waste_log`).
- **Costo promedio:**
  - Toda entrada externa actualiza `items.avg_price`, también en áreas no centrales.
  - Traslados y requerimientos (`INTERNAL_MOVEMENTS`) no lo cambian.
  - Las compras en otra moneda se convierten con su `exchange_rate`.
- **Costo de receta:** `getRecipeById` devuelve `lineCost` y `ledgerQty` por línea, con la cantidad convertida con `toLedgerQty` y dividida por el rendimiento.
- **Pendiente:** el kardex sigue en dos tablas físicas; `stock_ledger` es la vista unificada para leer y reportar.

## Descarga por venta (desde 2026-12-03)

- **Una sola función: `syncOrderDischarge(orderId, actor?, { empty? })`.** La usan:
  - la creación del pedido (`autoDischargeOnOrderCreated`);
  - la edición del mozo (`add` / `remove` / `update_qty`);
  - la anulación de ítems;
  - mover ítems (`order-move`);
  - la cancelación (`reverseDischargeForOrder` = `empty`).
- **Cómo calcula:**
  - Objetivo: lo que el pedido necesita hoy (ítems vigentes × receta activa + extras), en unidad de kardex.
  - Lo ya descontado se lee del **kardex**: movimientos `DV-<id>`, `DV-ADJ-<id>` y `DV-VOID-<id>` posteriores a la creación del pedido.
  - Se descuenta o se repone solo la diferencia.
  - La reposición va al costo con que se descontó.
- **Garantías:**
  - Transacción con `pg_advisory_xact_lock` por pedido.
  - El saldo se bloquea por fila (`FOR UPDATE`) en `applyStockExit` y `applyStockEntry`.
  - Una fila `sales_discharge` por pedido (`order_id` UNIQUE): se reutiliza, nunca "Ya existe una descarga".
- **Avisos:** los insumos que quedan en negativo vuelven en `warnings`.
- **No vuelvas a escribir** salidas o entradas sueltas de descarga en otros servicios: llama a `syncOrderDischarge`.
- **Endpoints manuales:** `POST /sales-discharge` y `/:id/process` siguen existiendo para descargas a mano desde el admin.

## Permisos

Las rutas que mueven stock o cambian documentos exigen el mismo permiso que la pantalla del admin (`requirePermission('almacen', …)` en `routes/admin/warehouse/index.ts`):

| Permiso | Rutas |
|---|---|
| `compras` | Documentos de compra |
| `requerimientos` | Requerimientos |
| `traslados` | Traslados |
| `salidas` | Salidas de stock |
| `porcionamientos` | Porcionamientos |
| `ajustes_inventario` | Ajustes de inventario |
| `recetas` | Recetas |
| `descargas_venta` | Descargas por venta |
| `kardex` | Actualizar estados de lotes |
| `configuracion` | Configuración |

Las lecturas y los maestros (categorías, áreas, proveedores, unidades, crear insumo al vuelo) siguen abiertos porque los usan otras pantallas. Una ruta nueva que mueva stock va con permiso.

## Hoja de ruta acordada (por fases)

- **Fase 0 (hecha 2026-12-03):**
  - descarga única y sincronizada;
  - venta sin stock que sí descuenta;
  - bloqueo por fila;
  - permisos en las rutas que mueven stock.
- **Fase 1 (hecha 2026-12-03, migración 0112):**
  - kardex con origen (`source_type`/`source_id` en ambos kardex) y vista unificada `stock_ledger`;
  - anulación con movimiento inverso en compras, requerimientos, traslados, salidas, porcionamientos y ajustes (`shared/stock-reversal.service.ts`);
  - conversión de unidades en un solo helper (`shared/units.ts`, `toLedgerQty`) para receta, costo de receta, descarga y validación;
  - promedio ponderado también en áreas no centrales y tipo de cambio en compras;
  - menú Almacén visible.
- **Fase 2 (hecha 2026-12-03, migración 0113):**
  - Reposición por área (`reorder.service.ts`):
    - punto de reorden `item_area_assignments.reorder_level` (si no hay, `items.min_stock`) y `reorder_qty`;
    - compara contra el proyectado (stock + requerimientos y compras en borrador);
    - sugerido: `reorder_qty` o llegar al doble del mínimo;
    - un área no central genera un requerimiento en borrador; el central se repone con compra.
  - Producción con receta de producción (`productions.service.ts`, tabla `productions`):
    - consume insumos convertidos y da de alta `servings × tandas` del insumo producido al costo real (sub-recetas);
    - se anula con movimiento inverso.
  - Porcionamiento:
    - usado = Σ equivalente × porciones y merma = entrada − usado;
    - el costo de la entrada se reparte por peso (la merma va al costo de la porción);
    - se rechaza si las porciones superan la entrada.
  - Lotes: salida FEFO (vence antes primero, vencidos al final) y estados recalculados al consultar `/batches`.
  - Lecturas dentro de la transacción: `create`/`process` de compras, requerimientos, traslados, salidas y porcionamientos devolvían `null` o datos viejos.
  - No aplica todavía: recepción con tolerancia de peso, porque no hay órdenes de compra.
- **Fase 3 (hecha 2026-12-03, migración 0114):**
  - Inventario físico con área congelada: con un ajuste abierto, `applyStock*` solo admite ventas y el propio ajuste.
  - Al cerrar el ajuste, una línea contada se ajusta contra el stock **actual** (las ventas durante el conteo no se descuentan dos veces); una línea no tocada no se ajusta.
  - Cierre mensual (`periods.service.ts`, `stock_period_closings`/`stock_period_balances`):
    - guarda los saldos al fin de mes (hora de Lima);
    - `assertPeriodOpen` bloquea compras con fecha de ingreso en un mes cerrado y la anulación de documentos procesados en él;
    - se reabre solo el último mes.
  - Recalcular costo promedio desde el kardex (vista previa y aplicar), en lugar de un recálculo automático: el kardex se ordena por hora de registro y no por fecha de documento, así que no hay movimientos "con fecha pasada" que reordenar.
- **Fase 4 (hecha 2026-12-03, migración 0115), con lo que faltaba del cuadro de ERPNext:**
  - Órdenes de compra (`purchase-orders.service.ts`):
    - borrador → aprobada → parcial → recibida (o cerrada/cancelada);
    - recepción con documentos de compra que nacen de la orden (`purchase_order_id`, `order_line_id`);
    - tolerancia `over_receipt_allowance_pct` (5 % por defecto);
    - anular la recepción descuenta lo recibido;
    - la reposición cuenta lo pendiente de las órdenes;
    - orden de compra sugerida para el central con el último precio de compra.
  - Unidades enteras: `measurement_units.must_be_whole` y `assertWholeQuantities` en compras, órdenes, requerimientos, traslados, salidas y porciones.
  - Reposición automática diaria (`src/jobs/warehouse-daily.ts`, 6:00 Lima): con `auto_reorder=true` crea un requerimiento en borrador por área y día. Recalcula los estados de los lotes. Se apaga con `WAREHOUSE_DAILY_JOB=false`. **No** se usa `src/jobs/index.ts`: su limpieza de tokens llama `getTenantDb()` fuera de contexto.
  - Baja de vencidos (`writeOffExpiredBatches`): crea una salida `write_off` que consume los lotes vencidos (`expiredFirst`).
- **Correcciones de la revisión (2026-12-03):**
  - Descarga:
    - `syncOrderDischarge` lee el pedido después del advisory lock;
    - un pedido `cancelled` siempre queda en cero;
    - las líneas guardan `order_item_id`/`order_item_qty` y un ítem ya vendido conserva su receta y solo se escala (`FrozenDischargeLine`).
  - Dividir cuenta (`order-splits`) copia los extras.
  - `lockDocumentStatus` en todo process/void/close (doble clic).
  - `lockStock` (saldo + insumo `FOR UPDATE`, creando el saldo en 0) antes de leer el kardex.
  - Conteo con marca `adjustment_lines.counted`, un solo conteo abierto por área y saldo bloqueado al cerrar.
  - Requerimiento al central de su sucursal (`findCentralArea`).
  - Lotes de reingreso (`REINGRESO`) para perecibles en entradas que no son compra.
  - `INTERNAL_MOVEMENTS` igual en vivo y en el recálculo.
  - Fechas Lima en `waste_log` y en los lotes.
  - Permiso en `DELETE /items/:id/areas/:areaId`.
  - Descarga manual con bloqueo y `allowNegative`.
- **Quedan como decisión:**
  - Kardex físico en dos tablas (se lee unificado con `stock_ledger`).
  - Recálculo de costos manual (el kardex se ordena por hora de registro).
- **Costo de la venta por área (2026-12-04, decisión del dueño):**
  - Qué cambió:
    - la descarga por venta sale al costo promedio **del área** de donde descuenta (`applyStockExit` con `useAreaCost`, saldo del área);
    - las líneas de `sales_discharge` se costean igual (`areaAvgCost`);
    - el costo de receta (`getRecipeById`) usa el área de producción de la sucursal.
  - Respaldo: si el área no tiene saldo, se usa `items.avg_price`.
  - Así cuadran el kardex del área, la descarga, el teórico vs real y el valor del stock del área (como la valorización por almacén de ERPNext).
- **Valorización por área en todo el almacén (2026-12-04), como ERPNext (costo por insumo y almacén):**
  - Salidas al costo del área de origen (`useAreaCost` / `areaAvgCost`):
    - traslados y requerimientos salen al costo del área origen y **entran al destino con ese mismo costo**, que se promedia allí;
    - las salidas usan el valor indicado o el costo del área;
    - el porcionamiento usa el costo del origen en su área;
    - la producción consume los insumos al costo del área;
    - los ajustes van al costo actual del área.
  - El kardex del central guarda el costo del central.
  - Anular un ingreso deshace su efecto también en el costo del área.
  - `items.avg_price` queda como promedio general (respaldo cuando el área no tiene saldo, e informativo).
  - El kardex registra la hora real de escritura (`clock_timestamp()`): con movimientos simultáneos, el orden coincide con el saldo.
- **Reportes estilo ERPNext (hecho 2026-12-04, `reports-erp.service.ts`, permiso `almacen.kardex`):**

  | Reporte nuestro | Equivalente en ERPNext |
  |---|---|
  | Resumen (tarjetas) | Workspace de Stock |
  | Balance | Stock Balance |
  | Antigüedad (cola FIFO desde el kardex) | Stock Ageing |
  | Evolución por mes o semana | Stock Analytics |
  | Mínimo recomendado | Itemwise Recommended Reorder Level |
  | Compras por proveedor o insumo | Purchase Analytics / Item-wise Purchase History |
  | Pendientes | Requested Items to Order and Receive |
  | Auditoría de saldos | Incorrect Balance Qty / Invariant Check |

  - Mínimo recomendado = consumo diario × (días de entrega + seguridad). Se aplica como punto de reorden con `POST /reports/recommended-reorder/apply` (permiso `gestionar_insumos`).
  - La auditoría compara el saldo actual contra el último movimiento del kardex y contra la suma del kardex.
- **Reportes (hecho 2026-12-03, `reports.service.ts`, permiso `almacen.kardex`):**
  - stock valorizado a una fecha;
  - teórico vs real (ventas + bajas + diferencia de inventario);
  - mermas por motivo;
  - vencimientos con valor en riesgo;
  - porciones posibles por plato;
  - rotación y cobertura;
  - bajo mínimo: la pantalla de Reposición.
- **Reportes por prioridad:**
  1. kardex y stock valorizado a una fecha;
  2. bajo mínimo / sugerido de compra (consumo diario × días de entrega + stock de seguridad);
  3. costo teórico vs. real;
  4. mermas por motivo;
  5. vencimientos con valor en riesgo;
  6. porciones posibles por plato;
  7. rotación y días de cobertura.
