# Caja — Cierre de turno

## POST `/api/cash/sessions/:id/close`

Cuerpo: `{ notes?: string, password?: string, authCode?: string, counted?: [{ method: string, amount: number }], geo? }`.
(`closingBalance` se sigue aceptando por compatibilidad, pero se ignora: el efectivo contado lo resuelve la API.)

### Conteo del cierre (activación por caja `CLOSE_BLIND_COUNT`, "Cierre a ciegas")

- **Apagada (por defecto) — declarado:** se declara tal cual lo registrado. `closingBalance` = efectivo del sistema, diferencia 0.
- **Encendida — a ciegas:** `counted` es obligatorio con `{ method: 'Efectivo', amount }` y un elemento por medio no efectivo
  (nombre del método de pago). Lo que falte cuenta como 0. `closingBalance` = efectivo contado; `difference` = contado − efectivo del sistema.
- En ambos modos se guarda `cash_sessions.closing_breakdown = { mode, methods: [{ method, isCash, expected, counted, difference }] }`
  ("Efectivo" = fondo + cobros en efectivo − egresos en efectivo; cada medio no efectivo con su neto del turno).

### GET `/api/cash/sessions/:id/close-count`

Para el diálogo de cierre (dueño o participante del turno, o `caja.ver_todos_turnos`):
`{ mode: 'blind' | 'declared', methods: [{ method, isCash, amount }] }`. A ciegas `amount` es `null`; declarado trae lo registrado
(aunque el usuario no tenga `caja.ver_contabilidad`).

- Si el turno **no** tiene pedidos abiertos, cierra como siempre (`password` no hace falta).
- Si tiene pedidos abiertos (pedidos de la sucursal que no estén cancelados y estén sin terminar o sin cobrar), exige una autorización:
  - `authCode`: código de 6 dígitos de la autorización remota (ver abajo). De un solo uso.
  - `password`: contraseña de un usuario con el permiso **`seguridad.autorizar_cierre_turno`** (los `rol_admin` siempre pueden autorizar).
  - Si llegan ambos (el admin manda los dos cuando el texto son 6 dígitos), se prueba primero el código y luego la contraseña.
  - Sin autorización o inválida responde **409**:
    `{ success: false, message, requiresAuthorization: true, openOrders: [{ id, trackingCode }] }`.
  - Autorizado, cierra el turno; los pedidos siguen abiertos y los cobra el turno siguiente (el ingreso va al turno de quien cobra, `collectedSessionId`).
- `closedBy` guarda el nombre del usuario que cierra. La auditoría (`audit_log`, módulo `caja`) registra quién autorizó y qué pedidos quedaron abiertos.

## Turno de caja y sucursal: el turno manda, no el cajero

Cada venta, cobro, devolución y comprobante va al **turno de la caja donde se opera**. El turno se resuelve así
(`getActiveSessionForUserInBranch`):
1. el turno de la **caja vinculada al equipo físico** (cabecera `X-Cash-Terminal`; el admin la envía en cada petición),
2. solo si la sucursal tiene **"Permitir elegir la caja en el POS"** (`branches.allow_cash_session_choice`, apagado por
   defecto): el turno elegido en el equipo (cabecera `X-Cash-Session`, "Vendiendo en: Caja 2 · Turno 27"); con el
   interruptor apagado esa cabecera se ignora,
3. el único turno del usuario en esa sucursal.

Solo cuentan los turnos **abiertos de esa sucursal en los que el usuario participa**; un turno indicado que no cumpla se ignora.
Si el usuario está en varios turnos de la sucursal y el equipo no indica ninguno, la API responde **409** al crear pedido:
"… este equipo no está vinculado a una caja. Vincúlalo en Configuración de Cajas…" (o "Elige en qué caja estás vendiendo"
si la sucursal permite elegir).
Un turno del usuario en **otra** sucursal no se usa ni bloquea: crear pedido cae al turno elegido o al turno abierto de la
sucursal (como el mozo), y cobrar exige un turno propio en esa sucursal.

## Varios turnos por cajero (`caja.turnos_multiples`)

Un usuario está como máximo en **un turno por caja**. Con el permiso `caja.turnos_multiples` ("Abrir turnos en varias cajas";
por defecto en `rol_admin_local` y `rol_cajero`) puede estar a la vez en turnos de varias cajas (n cajas, un cajero). Sin él,
un solo turno abierto. Se propaga a los tenants solo al arrancar la API (`docker/start.sh` ejecuta `rbac:add-missing --apply`; se desactiva con `RUN_RBAC_SYNC_ON_START=false`).

- `GET /api/cash/sessions/mine/open`: turnos abiertos del usuario con `registerName` y `series` de la caja (selector del POS).
- `GET /api/cash/sessions/mine`: el turno que indica el equipo (o el más reciente).

## Propinas por turno

La propina se guarda en cada cobro (`cash_movements.tip_amount`) y ya está incluida en el monto del ingreso
(si el cobro es en efectivo, también en `expectedBalance`). Para mostrarla aparte:
- `GET /cash/sessions/:id` incluye `totalTips` y `cashTips` (string decimal): propinas del turno y la parte en efectivo.
  Los cobros revertidos (egreso `reference = 'reverso'` del mismo pedido/cuenta en el turno) no cuentan. Se ocultan sin `caja.ver_contabilidad`.
- `GET /cash/reports/summary` incluye `kpis.totalTips` y `kpis.cashTips`; `GET /cash/reports/sessions` incluye `totalTips` por turno.
- `GET /cash/reports/export`: `totalTips` y `participantNames` por turno y `tipAmount` por movimiento.
- **Pago mixto** (`recordOrderMultiPaymentIncome`): desde 04/11/2026 guarda la propina como el cobro simple y la cuenta
  dividida (`amount` = pago + propina, `tipAmount` aparte). Los pagos mixtos anteriores no tienen la propina en caja.
- **Propinas por mozo** (`/staff/reports/summary` → `kpis.tipsTotal`/`tipsCount`; `/staff/reports/ranking` → `tipsTotal`):
  propinas de los cobros de pedidos con ese mozo asignado (`orders.waiter_id`), sin revertidos, por la sucursal del pedido.
- Limitación conocida: si un pedido/cuenta se cobra, se revierte y se vuelve a cobrar en el mismo turno, la propina del
  segundo cobro no cuenta (el filtro excluye por pedido/cuenta con reverso).

## Turno compartido por caja (por sucursal, apagado por defecto)

Interruptor `branches.shared_cash_session` (migración `0097`), editable con `PATCH /api/branches/:id` `{ sharedCashSession: boolean }`.

- **Apagado (por defecto):** como siempre; cada usuario abre su propio turno y una caja puede tener varios turnos abiertos.
- **Encendido:** `POST /cash/sessions/open` sobre una caja que ya tiene un turno abierto **no crea otro**: el usuario se une a ese
  turno (tabla `cash_session_participants`) y responde **200** `{ success, message: "Continúas el turno compartido …", data: { …turno, joined: true } }`.
  Se ignoran `openingBalance`, tipo de cambio y notas. Si la caja no tiene turno abierto, se abre uno nuevo (**201**) como siempre.
  Sigue aplicando el control de equipos y la regla "un usuario, un turno abierto".
- El turno abierto de un participante (`GET /cash/sessions/mine` y todos los cobros, pedidos, devoluciones y comprobantes que usan
  `getActiveSessionForUser`) es el turno compartido: todo entra a la misma liquidación.
- Cualquier usuario con `caja.cerrar_sesion` puede cerrarlo (igual que hoy, el cierre no exige ser el cajero que abrió).
- `GET /cash/registers` (`openSessions[]`), `GET /cash/sessions` y `GET /cash/sessions/:id` incluyen `participants: [{ userId, name, joinedAt }]`;
  un participante puede ver el detalle y los montos de su turno compartido. `GET /cash/reports/sessions` incluye `participantNames`.
- Auditoría: "(usuario) continúa el turno compartido (código) de (caja)".

## Control de equipos de caja (por sucursal, apagado por defecto)

Dos interruptores en `branches` (migración `0096`), editables con `PATCH /api/branches/:id`:

| Campo | Efecto en `POST /cash/sessions/open` y `POST /cash/sessions/:id/close` |
|---|---|
| `requireCashTerminal` | Exige la cabecera `X-Cash-Terminal` con el token de un equipo vigente vinculado a **esa caja**. Si no: **403** `{ success:false, requiresTerminal:true, message }`. |
| `requireCashLocation` | Exige `geo` con `status: 'ok'`, `lat`/`lng` y precisión ≤ 5 km. Si no: **422** `{ success:false, requiresLocation:true, message }`. |

- Quien tiene **`caja.gestionar_cajas`** (y `rol_admin`) opera desde cualquier equipo y sin ubicación.
- Con ambos apagados no se exige nada (antes el cierre exigía siempre la ubicación). Si llega `geo`, se guarda en `audit_log`
  (`latitude`, `longitude`, `geo_accuracy`, `geo_status`, `distance_to_branch`, migración `0094`) junto con la IP;
  la distancia se calcula contra `branches.address.lat/lng`.
- El login (`POST /api/admin/login`) acepta el mismo `geo` y solo lo registra en Auditoría (no bloquea).

## Vinculación de equipos — `/api/cash-terminals`

Los secretos (token del equipo, PIN, token de enlace) solo se guardan como hash SHA-256 y se muestran una única vez.

| Método y ruta | Permiso | Request | Response |
|---|---|---|---|
| `POST /pairing-codes` | `caja.gestionar_cajas` | `{ registerId }` | **201** `{ code (6 dígitos), token, expiresAt, registerId, registerName, branchId, branchName }` — vence en 15 min, un solo uso |
| `POST /pair` | sesión + `caja.abrir_sesion` o `caja.gestionar_cajas` | `{ code? , token?, deviceName? }` | **201** `{ terminalToken, terminal: { id, name, registerId, registerName, branchId, branchName, pairedAt } }`; código inválido/usado/vencido **410** |
| `GET /current` | sesión | cabecera `X-Cash-Terminal` | `data`: el equipo vigente o `null` |
| `GET /?branchId=` | `caja.gestionar_cajas` | — | equipos vigentes con `lastSeenAt` y `pairedByName` |
| `DELETE /:id` | `caja.gestionar_cajas` | — | revoca el equipo (su token deja de servir) |

`/pair` está limitado a 15 intentos cada 15 minutos por IP.

## Autorización remota de cierre — `/api/cash-terminals/close-requests`

1. El cajero pide la autorización: `POST /close-requests` `{ sessionId }` (sesión + `caja.cerrar_sesion`) → **201** `{ id, requestToken, expiresAt }` (30 min).
   El admin envía por WhatsApp el enlace `/autorizar-cierre?r=<requestToken>`.
2. El supervisor abre el enlace en su celular, **sin sesión** (solo `X-Tenant-Slug`):
   - `GET /close-requests/:token` → resumen `{ status, expiresAt, sessionCode, sessionOpen, cashierName, registerName, branchName, openOrdersCount, openOrdersTotal }`.
   - `POST /close-requests/:token/approve` `{ password }` → valida la contraseña (mismo criterio que el cierre) y devuelve **200** `{ code (6 dígitos), expiresAt, approvedByName }`.
     Contraseña incorrecta **403** (indica intentos restantes); a los 5 fallos la solicitud queda bloqueada (**423**); ya aprobada **409**; vencida **410**.
     Limitado a 15 intentos cada 15 minutos por IP.
3. El cajero cierra con `authCode` en `POST /cash/sessions/:id/close`. El código sirve una sola vez y para ese turno; 5 códigos erróneos bloquean la solicitud.

La contraseña del supervisor nunca viaja al cajero ni por WhatsApp.

En Auditoría, las rutas con `/orders/:id` muestran el número de pedido (`#trackingCode`) en lugar del id interno.

## Liquidación de cajero — GET `/api/cash/sessions/:id/liquidation?user=`

Solo lectura. Exige `caja.ver_contabilidad` y, como el detalle del turno, `caja.ver_todos_turnos` o ser el cajero/participante del turno. Sirve con el turno abierto (parcial, `isFinal: false`) o cerrado (definitiva). El admin la imprime como PDF A4 ("Liquidación" en el cierre de turno y en Reportes → Turnos).

- `documents`: comprobantes del turno. Uno pertenece al turno si su pedido o cuenta dividida **se cobró** en él; si está pendiente de pago, si el pedido **se generó** en él. Las notas de crédito van al turno en que se emitieron (serie de la caja del turno y hora dentro del turno). Cada documento trae `paidAmount` (cobrado, **propina incluida**) y `paidTip` (la propina): venta + propina = cobrado.
- `payments.cash` / `payments.other`: cobros agrupados por medio de pago (`isCash` congelado en el movimiento) con documento, hora, venta, **cobrado (propina incluida)**, propina, retención, N.º de operación y usuario.
- `expenses` (gastos, retiros y devoluciones), `incomes` (ingresos y depósitos manuales), `discounts`, `otherShiftOrders` (pedidos generados en otro turno y cobrados en este), `correlatives` (del/al, emitidos y anulados por serie).
- `summary`: cobrado (efectivo / otros), de ello ventas y propinas, retención, documentos (valor venta, impuestos, total, n.º, promedio), notas de crédito, por cobrar, descuentos, egresos y el arqueo del turno (fondo, esperado, declarado, diferencia).
- `user` (opcional) filtra por el usuario que registró cada operación; `users` lista los disponibles. El arqueo siempre es del turno completo.

Usuario de cada cobro: quien registró el pago (`order_payments.created_by_id`), porque `cash_movements.created_by` suele quedar como `sistema`.

## Liquidación por cajero — GET `/api/cash/liquidation/cashier?userId=&branchId=&from=&to=`

Todo lo que cobró un cajero en los turnos de la sucursal con actividad en el rango (máx. 31 días), sea cual sea la caja:
`turnos[]` (cada uno con su serie, documentos, cobros por medio de pago y resumen), `byMethod` y `totals`
(cobrado, de ello ventas y propinas, retención, documentos). Exige `caja.ver_contabilidad`; ver a otro cajero exige
`caja.ver_todos_turnos`. El arqueo de efectivo se cuadra por turno (su caja), no por cajero.

## Cambiar la forma de pago de una venta cobrada

`PATCH /api/orders/:id/payment-method` — permiso `pedidos.cambiar_forma_pago` (403 sin él; por defecto Cajero y administradores) — body `{ payments: [{ paymentMethodId, paymentMethod, amount, tipAmount? }], reason, password?, splitId? }`.

- **Turno de cobro abierto:** se reemplazan sus ingresos de la venta y se recalcula el turno. Contraseña solo si la caja tiene la activación `PASSWORD_CHANGE_PAYMENT_METHOD`.
- **Turno de cobro cerrado:** contraseña **siempre** obligatoria (de un usuario con `seguridad.autorizar_cambiar_forma_pago` o un `rol_admin`). El turno cerrado no se toca (su cuadre y su liquidación quedan como se cerraron). En el turno abierto de quien hace el cambio, en la misma sucursal, se registran movimientos con `reference = 'cambio_forma_pago'`: un **egreso** por cada pago vigente (`order_payments`) y un **ingreso** por cada pago nuevo, sin propina (la propina queda en el turno original). El nuevo reparto debe sumar lo mismo que lo cobrado (422 si no). Sin turno abierto propio en la sucursal: 422.
- No afecta a SUNAT: el comprobante solo informa Contado/Crédito, no el medio de pago; no se anula ni se reemite.
- Errores: 422 (turno cerrado sin contraseña, sin turno abierto o total distinto), 403 (contraseña inválida).

## Reportes del cierre de turno: impresora y correos por caja

`PATCH /api/cash/registers/:id` acepta dos campos opcionales (migración `0100_add_cash_register_report_settings`):

| Campo | Tipo | Qué hace |
|---|---|---|
| `reportPrinterId` | `number \| null` | Impresora de reportes de la caja (de la misma sucursal; si no, 400). `null` la quita. |
| `reportEmails` | `string[]` | Correos que reciben los PDF del cierre: sin vacíos ni repetidos, máximo 10, todos válidos. |

Activación por caja **`CLOSE_AUTO_PRINT_REPORTS`** ("Impresión automática al cerrar el turno", módulo `impresion`,
tarea de despliegue `0003`): con ella y `reportPrinterId`, el admin imprime en esa impresora, sin preguntar, el arqueo,
el paloteo de producción y las anulaciones del turno. Si la impresora o el agente fallan, se elige a mano como siempre.

### POST `/api/cash/sessions/:id/email-report` (permiso `caja.cerrar_sesion`)

`multipart/form-data` con uno o más `files` (PDF, máx. 5 archivos de 5 MB). Envía a los `reportEmails` de la
caja del turno (los destinatarios nunca vienen del request) un resumen del turno y los PDF adjuntos. El admin lo llama
al cerrar el turno con la liquidación del cajero y el PDF de paloteo y anulaciones. Solo turnos cerrados y con acceso
al turno (dueño, participante o `caja.ver_todos_turnos`). 422 si falta SMTP, la caja no tiene correos o los archivos
no son válidos. Se envía desde el **correo de envío del restaurante** (ver `docs/admin/mail-settings.md`); si no está configurado o está desactivado, 422.

## Ingresos y egresos de caja (movimientos manuales)

### POST `/api/cash/sessions/:id/movements` (permiso `caja.registrar_movimiento`)

Cuerpo: `{ movementType: 'expense'|'income'|'withdrawal'|'deposit', amount > 0, concept?, reasonId?, paymentMethod?, reference? }`.
- `reasonId`: categoría de la sucursal del turno, de tipo **`cash_expense`** (egreso/retiro) o **`cash_income`** (ingreso/depósito).
  Se administran en Motivos (`/api/reasons`, tipos nuevos). Sin `concept`, el concepto es la descripción de la categoría.
- Las referencias `reverso`, `devolucion` y `cambio_forma_pago` están reservadas para los ajustes automáticos (400).
- `cash_movements.reason_id` (migración `0105_add_cash_movement_reason`). Categorías por defecto: tarea de despliegue `0005`.

### Reporte de caja (`/api/cash/reports/summary`)

`kpis.totalIncome` = ventas netas (cobros − reversos) + ingresos de caja; `kpis.totalExpense` = solo gastos registrados a mano.
Ajustes automáticos aparte: `totalReversal` (anulación / cambio de documento), `totalRefund` (devoluciones), `paymentChangeMoves`.
Filtro opcional `sessionId` (turno puntual) en **todos** los reportes de `/cash/reports/*` (summary, sessions, movements, voids, production, export); el admin manda además las fechas de apertura y cierre de ese turno. Sin `sessionId`, nada cambia.
`topExpenseConcepts` agrupa los egresos manuales (gastos y retiros de efectivo) por categoría (o concepto; un retiro sin categoría sale como `Retiro: <concepto>`). Los movimientos traen `kind` y `category`.

## Anular y volver a cobrar (cambio de documento)

- Al anular el comprobante, cada ingreso vigente del pedido recibe un reverso (`reference='reverso'`): en su turno si
  sigue abierto; si ya cerró, en el turno abierto de quien anula en esa sucursal.
- Al volver a cobrar el pedido, el nuevo ingreso **sí** se registra (antes se omitía porque ya existía uno, aunque revertido).
- Un pedido puede anularse y cobrarse varias veces: los reversos se emparejan con los ingresos por orden.


## Comprobante y código de pedido en los movimientos (tickets)

`GET /cash/sessions/:id` (movements) y `GET /cash/reports/movements` devuelven además:
- `orderCode`: código del pedido con sufijo de cuenta dividida (`20260090-1`, `-2`… por orden de creación de las cuentas; sin dividir, el tracking code). Mismo código en el comprobante impreso (`meta.orderTrackingCode`), la liquidación y el listado de Facturación.
- `documentNumber` / `documentType`: comprobante de venta del cobro (mismo pedido/cuenta, emitido más cerca del cobro).
- Reporte de movimientos: también `splitId`, `tipAmount` y `reference` (reversos = `reverso`).

## Paloteo de producción a precio de carta

`GET /cash/reports/production` valora cada línea a precio de carta: las cortesías por `courtesy_amount` y las líneas con descuento del pedido por `total_price + discount_amount`. Descuentos y cortesías solo afectan a la venta.

## Cobros revertidos (anular y volver a cobrar)

Cada egreso `reference = 'reverso'` anula el cobro **más antiguo** aún vigente de su pedido/cuenta en el turno (`shared/cash-reversal.service.ts`, misma regla que `unreversedSaleIncomes`). Lo usan las propinas del turno, el resumen del reporte de cajas y las propinas por mozo. La liquidación aplica la misma regla: el cobro revertido y su reverso no cuentan como cobrado ni como egreso, y cada cobro suma solo a su comprobante (anulado o vigente). Antes, un reverso descartaba todos los cobros de la cuenta (una cuenta anulada y vuelta a cobrar perdía su propina nueva).


## Exigir turno propio para comandar (por sucursal, encendido por defecto)

`branches.require_own_shift_to_order` (migración tenant `0106`, default `true`; se edita con `PATCH /branches/:id` → `requireOwnShiftToOrder`).
Con la opción encendida, `POST /waiter/orders` responde **409** `{ code: 'OWN_SHIFT_REQUIRED' }` si quien crea el pedido tiene `caja.abrir_sesion` y **no** tiene su propio turno abierto en la sucursal: su venta caería en el turno de otro cajero. Los mozos (sin ese permiso) siguen comandando con el turno abierto de la sucursal, como antes. Apagada, vale la regla anterior (cualquier turno abierto de la sucursal).

## Correcciones de turno (auditadas)

### PATCH `/api/cash/sessions/:id/correction` — permiso `caja.corregir_turno`
Corrige el fondo inicial de un turno abierto o cerrado y, si está cerrado, el efectivo contado. Recalcula
`expectedBalance` (fondo + cobros en efectivo − egresos en efectivo), `difference` y la fila "Efectivo" de
`closingBreakdown`. Body: `{ openingBalance?, openingBalanceForeign?, countedCash?, reason }` (motivo de 5 a 300
caracteres, al menos un monto). Escribe `audit_log` (ADJUST) con antes, después y motivo.

### POST `/api/cash/sessions/:id/reopen` — permiso `caja.reabrir_turno`
Reabre un turno cerrado solo si es el **último de su caja**, la caja no tiene otro turno abierto y el cajero no
queda en dos turnos sin `caja.turnos_multiples`. Limpia `closedAt`, `closedBy`, `closingBalance`, `difference` y
`closingBreakdown` (el cierre anterior queda en `audit_log`). Body: `{ reason }`.

## Tipo de cambio SUNAT

### GET `/api/exchange-rates/sunat?fecha=AAAA-MM-DD`
Solo lectura. Tipo de cambio oficial SUNAT (sin fecha = hoy en Lima):
`{ fecha, fechaPublicacion, compra, venta, exacto, fuente }`. Fuente: Facturacion-API `GET /api/tipo-cambio`
(`RUC_API_URL`); si no responde, el TXT público de SUNAT del día. 404 si no hay dato. El admin lo usa para
precargar el "tipo de cambio oficial" al abrir turno (editable) y en "Traer de SUNAT" de Tipos de Cambio.
