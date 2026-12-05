# Consulta pública de comprobantes electrónicos (`/api/client/comprobantes`)

Permite al cliente final consultar y descargar **PDF, XML firmado y CDR de SUNAT** de un comprobante electrónico emitido por el restaurante, sin iniciar sesión.

- **Resolución de tenant:** cabecera `X-Tenant-Slug` (vía `tenantContextMiddleware`).
- **Rate limit:** `publicConsultaLimiter` — **15 peticiones por minuto** por IP y tenant.
- **Alcance:** solo comprobantes electrónicos SUNAT (`01` Factura, `03` Boleta, `07` Nota de Crédito) aceptados por SUNAT (`status = 'issued' && sunatStatus = 'ACEPTADO'`) o anulados mediante Nota de Crédito aceptada (`status = 'voided' && voidedSunatStatus = 'ACEPTADO'`). No expone Notas de Venta, Cortesías, borradores ni documentos rechazados.

---

## 1. `POST /api/client/comprobantes/consulta`

Valida los 5 datos exactos del comprobante y devuelve un payload saneado (sin datos internos de caja ni operador) junto con un `downloadToken` temporal (HMAC-SHA256, 5 minutos, ligado al `tenantId`).

### Request (`application/json`)

```json
{
  "documentType": "03",
  "series": "B001",
  "sequential": 15,
  "issueDate": "2026-12-05",
  "total": 45.50
}
```

### Respuesta `200`

```jsonc
{
  "success": true,
  "data": {
    "status": "ACEPTADO", // "ACEPTADO" | "ANULADO"
    "isVoided": false,
    "voidedCreditNoteNumber": null,
    "xmlFilename": "20123456789-03-B001-00000015",
    "downloadToken": "<token-hmac-5-min>",
    "downloads": { "pdf": true, "xml": true, "cdr": true },
    "receipt": {
      "document": { /* campos fiscales saneados; createdBy = null */ },
      "lines": [ /* líneas del comprobante + taxes */ ],
      "courtesyLines": [],
      "taxBreakdown": [ /* totales por impuesto */ ],
      "emisor": { "ruc": "...", "name": "...", "address": "...", "logoUrl": "data:image/png;base64,..." },
      "branch": { "name": "...", "phone": null, "email": null, "address": "..." },
      "paymentSummary": null,
      "meta": { /* fechas, moneda, servicio, etiqueta del doc. del comprador */ }
    }
  }
}
```

### Errores
- `400` — Validación de formato de campos.
- `404` — Respuesta uniforme *"No se encontró un comprobante electrónico con los datos ingresados"* (sin revelar qué campo falló).
- `429` — Límite de 15 consultas/minuto superado.

---

## 2. `POST /api/client/comprobantes/descarga`

Descarga el archivo **XML** firmado o el **CDR ZIP** desde el facturador, validando el `downloadToken` contra el `tenantId` del contexto actual y el `facturadorComprobanteId` en BD.

### Request (`application/json`)

```json
{
  "token": "<downloadToken>",
  "format": "xml"
}
```

- `format`: `"xml"` o `"cdr"`.

### Respuesta `200`
- Binario (`application/xml; charset=utf-8` o `application/zip`), con `Content-Disposition: attachment; filename="..."`, `Cache-Control: no-store` y `X-Content-Type-Options: nosniff`.

### Errores
- `401` — Token inválido o expirado (>5 min).
- `403` — Token perteneciente a otro tenant.
- `404` — Archivo no disponible para el comprobante.
- `503` — Servicio de facturación temporalmente no disponible.
