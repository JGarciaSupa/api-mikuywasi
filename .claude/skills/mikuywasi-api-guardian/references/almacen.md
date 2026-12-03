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
  - `items.avg_price` es el promedio global, pero solo lo actualizan las entradas a áreas **centrales**. Las compras a otras áreas solo cambian el promedio del área y del snapshot.
  - El tipo de cambio de la compra (`exchange_rate`) **no se aplica**: una compra en USD entra al kardex en dólares.
  - Recetas: el costo es Σ `qty × avg_price`, **sin convertir unidades** (`recipes.service.ts`).
- **Conversión de unidades con dos criterios distintos:**
  - Descarga (`sales-discharge.service.ts`, `lineStockQty`): convierte cuando la unidad de kardex difiere de la de costo y la unidad de la línea no es la de kardex.
  - Validación previa de stock (`client/tenant.service.ts validateOrderStockBeforeCreate`): convierte solo si `recipe_lines.is_cost`.
- **Anulación:**
  - Solo la descarga por venta se revierte con movimiento inverso.
  - Compras, traslados, salidas, porcionamientos y ajustes **procesados no se pueden anular**.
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
- **Fase 1:**
  - kardex único con origen del movimiento;
  - anulación con movimiento inverso en todos los documentos;
  - conversión de unidades en un solo helper (compra, receta, descarga y validación);
  - promedio ponderado correcto (también en áreas no centrales) y tipo de cambio;
  - mostrar el menú Almacén.
- **Fase 2:**
  - mínimos por área con requerimiento sugerido (cocina ← central ← compra), usando el proyectado;
  - recepción de compra con tolerancia de peso;
  - porcionamiento con reparto de costo y merma estándar;
  - recetas de producción y sub-recetas (como el BOM multinivel de ERPNext);
  - lotes con salida por fecha de vencimiento (FEFO) y un cron de estados.
- **Fase 3:**
  - inventario físico con congelamiento por fecha y rol;
  - cierre mensual de saldos (Stock Closing Balance);
  - recálculo de costos asíncrono para movimientos con fecha pasada.
- **Reportes por prioridad:**
  1. kardex y stock valorizado a una fecha;
  2. bajo mínimo / sugerido de compra (consumo diario × días de entrega + stock de seguridad);
  3. costo teórico vs. real;
  4. mermas por motivo;
  5. vencimientos con valor en riesgo;
  6. porciones posibles por plato;
  7. rotación y días de cobertura.
