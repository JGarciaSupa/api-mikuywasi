# Extras — Vínculo masivo de grupos por categoría

Base: `/api/products` · Cabecera `X-Tenant-Slug` · `Authorization: Bearer <token>`

## POST `/extra-groups/:id/bulk-assign`

Vincula o desvincula el grupo de extras `:id` con todos los productos de una categoría y, por defecto, de sus subcategorías. Solo cuenta productos de la misma marca del grupo (o de categorías globales sin sucursal).

- Permiso: `menu.gestionar_extras`
- Al vincular **no** modifica las asignaciones existentes ni sus `extraIds` puntuales; solo crea las que faltan con `extraIds = null` (todos los extras del grupo).
- Al desvincular borra la asignación del grupo en esos productos (incluidas las que tenían extras puntuales) y la regla automática de esas categorías.

### Request
```json
{
  "categoryId": 12,
  "includeSubcategories": true,
  "action": "link",
  "rememberForNewProducts": true,
  "dryRun": true
}
```
| Campo | Tipo | Requerido | Notas |
|---|---|---|---|
| `categoryId` | number | sí | Categoría o subcategoría |
| `includeSubcategories` | boolean | no | Default `true` |
| `action` | `"link"` \| `"unlink"` | sí | |
| `rememberForNewProducts` | boolean | no | Solo con `link`. Guarda una regla para que los productos que se creen, importen o muevan a la categoría reciban el grupo |
| `dryRun` | boolean | no | `true` = solo cuenta, no escribe (para confirmar en el panel) |

### Response 200
```json
{ "success": true, "data": { "matched": 112, "alreadyLinked": 3, "affected": 109 } }
```
- `matched`: productos encontrados en la(s) categoría(s).
- `alreadyLinked`: de esos, cuántos ya tenían el grupo.
- `affected`: los que se vinculan (`link`) o desvinculan (`unlink`).

### Errores
- `400` validación, grupo o categoría no encontrados, o categoría de otra marca.
- `401` sin token · `403` sin el permiso.

## GET `/extra-groups/:id/category-links`

Reglas automáticas del grupo. Permiso: `menu.gestionar_extras`.

```json
{ "success": true, "data": [{ "categoryId": 5, "categoryName": "Bebidas", "parentId": null, "includeSubcategories": true }] }
```

## DELETE `/extra-groups/:id` y `/extra-groups/:groupId/extras/:id`

Sin ventas: se borra (`data.archived = false`). Si alguna opción ya está en pedidos (`order_item_extras`, historial de la venta), responde **409** `{ requiresConfirmation: true, references: <n.º de pedidos>, message }`. Reintentando con `?force=true`:
- **Grupo**: se archiva (`is_active = false`, se quitan sus asignaciones a productos y sus vínculos por categoría). `data.archived = true`.
- **Opción**: se desactiva (`is_active = false`). `data.archived = true`.

Los pedidos antiguos siguen mostrando las opciones. Antes devolvía "Error interno del servidor" (violación de FK).

## DELETE `/extra-groups/:id/category-links/:categoryId`

Quita la regla automática. Los productos ya vinculados se quedan como están. Permiso: `menu.gestionar_extras`.

## Permisos del resto de rutas de extras

| Ruta | Permiso |
|---|---|
| `POST/PATCH/DELETE /extra-groups[/:id]`, `POST/PATCH/DELETE /extra-groups/:groupId/extras[/:id]` | `menu.gestionar_extras` |
| `POST /:id/extra-groups`, `DELETE /:id/extra-groups/:groupId` | `menu.gestionar_extras` o `menu.gestionar_productos` |
| Lecturas (`GET /extra-groups/all`, `/extra-groups/:id`, `/extra-groups/:id/products`, `/:id/extra-groups`) | Solo sesión |


## Reglas por producto y "elegir por cantidad" (migración tenant `0107`)

- `product_extra_groups.allow_repeat` (`allowRepeat`): el grupo se elige **por cantidad** — cada opción lleva contador (2 Fresa + 1 Vainilla) y el mínimo/máximo cuentan **unidades**. Apagado: cuentan opciones distintas (comportamiento anterior).
- `product_extra_group_assignments.min_selections` / `max_selections`: reglas del grupo **para ese producto** (null = las del grupo). Un solo grupo "Sabor" sirve para 1, 2 o 3 bolas.
- `POST /products/:id/extra-groups` acepta `minSelections` / `maxSelections` (opcionales; ausentes = sin cambio; null = volver a las del grupo; mínimo ≤ máximo).
- `GET /products/:id/extra-groups` devuelve por grupo las reglas **efectivas**: `minSelections`, `maxSelections`, `isRequired = minSelections > 0` y `allowRepeat`.
- Las cantidades viajan como siempre en `extras: [{ extraId, qty }]` (`order_item_extras.qty`).
