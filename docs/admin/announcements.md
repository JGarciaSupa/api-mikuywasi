# Avisos de plataforma para el restaurante (`/api/admin/announcements`)

## GET `/active`
Avisos que el Super Admin publicó y que están vigentes **ahora** para el tenant de la petición
(`X-Tenant-Slug`): los de `audience = all` y los que eligieron a este tenant. El filtro se hace en el
servidor con el tenant del contexto; el cliente no envía ningún id.

- Auth: `authMiddleware` (cualquier usuario con sesión). Sin permiso específico.
- Orden: `critical` → `warning` → `info`; dentro de cada tipo, el editado más recientemente primero.
- Los datos se leen de la BD master con caché de 60 s.

```json
{ "success": true, "data": [{
  "id": 1, "title": "Actualiza tu IGV a 15%", "message": "Desde el 01/01/2027…",
  "severity": "warning", "startsAt": null, "endsAt": null, "updatedAt": "2026-12-31T15:00:00.000Z"
}] }
```
`updatedAt` sirve para saber si el usuario ya leyó esa versión del aviso.
