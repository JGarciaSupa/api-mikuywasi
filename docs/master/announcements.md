# Avisos de plataforma (`/api/master/announcements`)

Mensajes que el Super Admin publica en la franja superior del admin de los restaurantes:
mantenimientos, mejoras, cambios de SUNAT. Todas las rutas exigen `masterAuthMiddleware` (super-admin).

Tablas (BD master, migración `0022_create_platform_announcements`):
- `platform_announcements`: `title` (≤120), `message` (≤1000), `severity` (`info` | `warning` | `critical`),
  `audience` (`all` | `selected`), `starts_at` (NULL = desde ya), `ends_at` (NULL = indefinido), `is_active`.
- `platform_announcement_tenants`: restaurantes elegidos cuando `audience = 'selected'` (se borran en cascada).

Estado calculado (`status`): `inactive` si `is_active = false`; `expired` si `ends_at <= ahora`;
`scheduled` si `starts_at > ahora`; si no, `active`.

## GET `/`
Lista todos los avisos, del más reciente al más antiguo.
```json
{ "success": true, "data": [{
  "id": 1, "title": "IGV 15%", "message": "…", "severity": "warning", "audience": "selected",
  "startsAt": null, "endsAt": "2027-01-15T05:00:00.000Z", "isActive": true,
  "createdAt": "…", "updatedAt": "…", "status": "active",
  "tenants": [{ "id": 3, "name": "Wine & Spirit", "slug": "wine-spirit" }]
}] }
```

## POST `/`
```json
{ "title": "Mantenimiento programado", "message": "El sistema no estará disponible de 02:00 a 03:00.",
  "severity": "critical", "audience": "all",
  "startsAt": "2027-01-10T00:00:00-05:00", "endsAt": "2027-01-11T03:00:00-05:00", "isActive": true }
```
- `severity` (por defecto `info`), `audience` (por defecto `all`), `isActive` (por defecto `true`).
- Fechas ISO 8601 **con zona** u omitidas/`null`. `endsAt` debe ser posterior a `startsAt`.
- `audience: "selected"` exige `tenantIds: number[]` con al menos un tenant existente.
- 201 con el aviso creado y `tenantIds`. 400 con `message` si la validación falla.

## PATCH `/:id`
Edición parcial con los mismos campos. Para activar/desactivar: `{ "isActive": false }`.
- Si se envía `tenantIds`, reemplaza la lista. Si se pasa a `audience: "all"`, la lista se vacía.
- Pasar a `selected` sin `tenantIds` solo es válido si el aviso ya era `selected`.
- 404 si el aviso no existe.

## DELETE `/:id`
Elimina el aviso y sus restaurantes. 404 si no existe.

## Caché
El endpoint de los restaurantes (`GET /api/admin/announcements/active`, ver `docs/admin/announcements.md`)
guarda los avisos activos 60 s en memoria. Crear, editar o borrar limpia la caché de esa instancia.
