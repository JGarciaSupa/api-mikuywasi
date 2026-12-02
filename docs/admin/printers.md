# Impresoras

## Diseño de comanda por impresora (2026-12-02)

`POST/PATCH` de impresoras aceptan `ticketLayout` (opcional; ausente = sin cambio). Se guarda en `printers.ticket_layout` (jsonb, `{}` por defecto = diseño de siempre; migración `0109_add_printer_ticket_layout`) y viaja con la impresora en el payload de despacho a cocina.

| Campo | Valores | Por defecto |
|---|---|---|
| `headerPosition` | `top` / `bottom` (área, ORDEN y MESA al final, para rieles que tapan la parte superior) | `top` |
| `topMarginLines` | 0–6 líneas en blanco al inicio | 0 |
| `showWaiter` / `showChannel` / `showTime` | boolean | `true` |
| `itemSize` | `large` / `normal` | `large` |
| `extrasLayout` | `vertical` (un sabor por línea) / `inline` | `vertical` |
