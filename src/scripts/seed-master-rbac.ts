import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { masterDb } from '../db';
import {
  actions,
  subActions,
  baseRoles,
  baseRolePermissions,
  tenantFeatureGrants,
  tenantRoleGrants,
  tenants,
} from '../db/master/schema';
import * as tenantSchema from '../db/tenant/schema';
import { fullSyncTenant } from '../core/master/services/rbac-sync.service';
import { isReservedPermission } from '../utils/reserved-permissions';

// ─────────────────────────────────────────────────────────────
// DATOS RBAC — definición completa del sistema GastroPro 360
// ─────────────────────────────────────────────────────────────

type SeedAction = {
  code: string;
  name: string;
  description: string;
  icon: string;
  order: number;
  subActions: Array<{ code: string; name: string; description: string; order: number }>;
};

type SeedRole = {
  code: string;
  name: string;
  description: string;
  subActionCodes: string[];
};

export const RBAC_ACTIONS: SeedAction[] = [
  {
    code: 'pedidos',
    name: 'Pedidos',
    description: 'Gestión de órdenes del restaurante.',
    icon: 'ReceiptText',
    order: 1,
    subActions: [
      { code: 'pedidos.ver_lista', name: 'Ver listado de pedidos', description: 'Acceder al listado de pedidos.', order: 1 },
      { code: 'pedidos.ver_detalle', name: 'Ver detalle de pedido', description: 'Ver el detalle de un pedido específico.', order: 2 },
      { code: 'pedidos.cambiar_estado', name: 'Cambiar estado', description: 'Actualizar el estado de un pedido.', order: 3 },
      { code: 'pedidos.cambiar_estado_pago', name: 'Cambiar estado de pago', description: 'Actualizar el estado de pago del pedido.', order: 4 },
      { code: 'pedidos.crear', name: 'Crear pedidos', description: 'Crear un nuevo pedido.', order: 5 },
      { code: 'pedidos.transferir', name: 'Transferir pedidos', description: 'Transferir un pedido generado a la caja para cobrarlo (bloquea la edición) y regresarlo.', order: 6 },
      { code: 'pedidos.mover_mesa', name: 'Mover pedidos entre mesas', description: 'Mover un pedido completo o productos seleccionados de una mesa a otra (fusiona si la destino tiene pedido).', order: 7 },
      { code: 'pedidos.operar_otros', name: 'Operar pedidos de otros usuarios o cajas', description: 'Retomar en el POS, cobrar y refacturar pedidos creados por otro usuario o en otra caja/turno (por ejemplo, si el cajero no está).', order: 8 },
      { code: 'pedidos.anular', name: 'Anular pedidos', description: 'Anular un pedido completo sin comprobante emitido (con comprobante se anula desde Documentos).', order: 9 },
      { code: 'pedidos.cambiar_forma_pago', name: 'Cambiar forma de pago de ventas cobradas', description: 'Cambiar el medio de pago de una venta ya cobrada (desde Facturación). Si el turno donde se cobró ya cerró, además pide la contraseña de un supervisor.', order: 10 },
      { code: 'pedidos.cortesia', name: 'Dar cortesías', description: 'Registrar un pedido completo o productos sueltos como cortesía (sin cobro). Pide motivo del catálogo y la contraseña de un supervisor.', order: 11 },
      { code: 'pedidos.descuento', name: 'Aplicar descuentos', description: 'Aplicar un descuento del catálogo al pedido. Pide motivo y la contraseña de un supervisor, salvo quien puede aplicarlos sin ella.', order: 12 },
      { code: 'pedidos.unir_mesas', name: 'Unir mesas (cuentas agrupadas)', description: 'Fusionar uno o más pedidos abiertos del mismo canal en una sola mesa/cuenta.', order: 13 },
      { code: 'pedidos.cambiar_mozo', name: 'Cambiar mozo del pedido', description: 'Reasignar un pedido abierto a otro mesero (reservado para Admin / Jefe de mozos).', order: 14 },
      { code: 'pedidos.hold_fire', name: 'Hold & Fire (tiempos de cocina)', description: 'Retener platos por tiempos (1°/2°/3°) y marcharlos a cocina cuando el cliente lo indique.', order: 15 },
    ],
  },
  {
    code: 'cocina',
    name: 'Cocina',
    description: 'Display y estado de órdenes en cocina.',
    icon: 'ChefHat',
    order: 2,
    subActions: [
      { code: 'cocina.ver_ordenes', name: 'Ver órdenes de cocina', description: 'Ver el panel de cocina con órdenes activas.', order: 1 },
      { code: 'cocina.actualizar_estado', name: 'Actualizar estado de orden', description: 'Marcar una orden como en preparación o lista.', order: 2 },
    ],
  },
  {
    code: 'menu',
    name: 'Menú',
    description: 'Gestión de productos, categorías, mesas y extras.',
    icon: 'UtensilsCrossed',
    order: 3,
    subActions: [
      { code: 'menu.ver_productos', name: 'Ver productos', description: 'Listar el catálogo de productos.', order: 1 },
      { code: 'menu.gestionar_productos', name: 'Gestionar productos', description: 'Crear, editar y eliminar productos.', order: 2 },
      { code: 'menu.ver_categorias', name: 'Ver categorías', description: 'Listar categorías del menú.', order: 3 },
      { code: 'menu.gestionar_categorias', name: 'Gestionar categorías', description: 'Crear, editar y eliminar categorías.', order: 4 },
      { code: 'menu.ver_mesas', name: 'Ver mesas', description: 'Ver las mesas del restaurante.', order: 5 },
      { code: 'menu.gestionar_mesas', name: 'Gestionar mesas', description: 'Crear, editar y eliminar mesas.', order: 6 },
      { code: 'menu.gestionar_extras', name: 'Gestionar extras', description: 'Administrar grupos de extras y modificadores.', order: 7 },
      { code: 'menu.gestionar_estaciones', name: 'Gestionar estaciones de cocina', description: 'Administrar el catálogo de estaciones de cocina y su ruteo por producto.', order: 8 },
      { code: 'menu.importar_productos', name: 'Importar productos', description: 'Carga masiva de productos desde archivo (uso del implementador).', order: 9 },
      { code: 'menu.exportar_productos', name: 'Exportar productos', description: 'Descargar el catálogo de productos en Excel o PDF (p. ej. para el acta de validación).', order: 10 },
    ],
  },
  {
    code: 'caja',
    name: 'Caja',
    description: 'Sesiones de caja y movimientos de efectivo.',
    icon: 'Landmark',
    order: 4,
    subActions: [
      { code: 'caja.ver_sesiones', name: 'Ver sesiones de caja', description: 'Listar sesiones y su historial.', order: 1 },
      { code: 'caja.abrir_sesion', name: 'Abrir sesión de caja', description: 'Iniciar una nueva sesión de caja.', order: 2 },
      { code: 'caja.cerrar_sesion', name: 'Cerrar sesión de caja', description: 'Cerrar y cuadrar la sesión activa.', order: 3 },
      { code: 'caja.registrar_movimiento', name: 'Registrar movimiento', description: 'Registrar entrada o salida de dinero.', order: 4 },
      { code: 'caja.gestionar_cajas', name: 'Gestionar cajas', description: 'Crear y editar cajas registradoras.', order: 5 },
      { code: 'caja.ver_contabilidad', name: 'Ver montos de caja', description: 'Ver fondo, ventas, efectivo, movimientos y arqueo del turno. Sin este permiso el cajero trabaja sin ver montos (a ciegas).', order: 6 },
      { code: 'caja.configurar_tipo_cambio', name: 'Configurar tipo de cambio', description: 'Administrar el tipo de cambio de las divisas.', order: 7 },
      { code: 'caja.ver_todos_turnos', name: 'Ver todos los turnos', description: 'Ver los turnos generados', order: 8 },
      { code: 'caja.turnos_multiples', name: 'Abrir turnos en varias cajas', description: 'Estar a la vez en el turno de varias cajas (uno por caja).', order: 9 },
      { code: 'caja.corregir_turno', name: 'Corregir turno', description: 'Corregir el fondo inicial o el efectivo contado de un turno (abierto o cerrado). Queda auditado con motivo.', order: 10 },
      { code: 'caja.reabrir_turno', name: 'Reabrir turno', description: 'Reabrir el último turno cerrado de una caja (si la caja no tiene otro turno abierto). Queda auditado con motivo.', order: 11 },
      { code: 'caja.anular_movimiento', name: 'Anular ingreso/egreso de caja', description: 'Anular recibos manuales de ingreso o egreso (RI/RE) en un turno abierto. Queda auditado con motivo.', order: 12 },
      { code: 'caja.abrir_gaveta', name: 'Abrir gaveta sin venta', description: 'Disparar la apertura manual del cajón de efectivo sin venta, registrando motivo en auditoría.', order: 13 },
      { code: 'caja.ver_anticipos', name: 'Ver anticipos de clientes', description: 'Consultar adelantos y señas vigentes, aplicados y devueltos.', order: 14 },
      { code: 'caja.registrar_anticipo', name: 'Registrar anticipo de cliente', description: 'Cobrar adelantos/señas de clientes en caja emitiendo recibo ANT.', order: 15 },
      { code: 'caja.aplicar_anticipo', name: 'Aplicar anticipo al cobrar', description: 'Cruzar saldo de anticipo de un cliente al pagar una cuenta en POS.', order: 16 },
      { code: 'caja.devolver_anticipo', name: 'Devolver o anular anticipo', description: 'Devolver saldo disponible de un anticipo generando egreso de caja autorizado.', order: 17 },
    ],
  },
  {
    code: 'facturacion',
    name: 'Facturación',
    description: 'Emisión y gestión de comprobantes electrónicos.',
    icon: 'FileText',
    order: 5,
    subActions: [
      { code: 'facturacion.ver_documentos', name: 'Ver documentos', description: 'Listar facturas y boletas emitidas.', order: 1 },
      { code: 'facturacion.emitir', name: 'Emitir comprobante', description: 'Generar una factura o boleta electrónica.', order: 2 },
      { code: 'facturacion.anular', name: 'Anular comprobante', description: 'Anular un documento emitido.', order: 3 },
      { code: 'facturacion.ver_pdf', name: 'Ver / descargar PDF', description: 'Descargar o visualizar el PDF del comprobante.', order: 4 },
      { code: 'facturacion.gestionar_series', name: 'Gestionar series', description: 'Administrar series de numeración.', order: 5 },
      { code: 'facturacion.gestionar_certificado', name: 'Gestionar certificado', description: 'Subir y gestionar el certificado digital.', order: 6 },
      { code: 'facturacion.pago_pendiente', name: 'Ventas con pago pendiente', description: 'Marcar una venta como "cliente no pagó" y luego como cobrada (requiere activarlo en la sucursal).', order: 7 },
      { code: 'facturacion.ver_registro_ventas', name: 'Registro de ventas e ingresos', description: 'Descargar el registro de ventas e ingresos (facturas, boletas y notas de crédito). Lo asigna gerencia a su rol.', order: 8 },
    ],
  },
  {
    code: 'almacen',
    name: 'Almacén',
    description: 'Inventario, compras, traslados, recetas y reportes.',
    icon: 'Warehouse',
    order: 6,
    subActions: [
      { code: 'almacen.ver_insumos', name: 'Ver insumos', description: 'Ver el catálogo de insumos y su stock.', order: 1 },
      { code: 'almacen.gestionar_insumos', name: 'Gestionar insumos', description: 'Crear y editar insumos.', order: 2 },
      { code: 'almacen.gestionar_categorias', name: 'Gestionar categorías', description: 'Administrar categorías y subcategorías de almacén.', order: 3 },
      { code: 'almacen.gestionar_unidades', name: 'Gestionar unidades', description: 'Administrar unidades de medida.', order: 4 },
      { code: 'almacen.ver_proveedores', name: 'Ver proveedores', description: 'Listar proveedores.', order: 5 },
      { code: 'almacen.gestionar_proveedores', name: 'Gestionar proveedores', description: 'Crear y editar proveedores.', order: 6 },
      { code: 'almacen.compras', name: 'Compras', description: 'Crear, procesar y anular documentos de compra.', order: 7 },
      { code: 'almacen.requerimientos', name: 'Requerimientos', description: 'Gestionar requerimientos internos.', order: 8 },
      { code: 'almacen.traslados', name: 'Traslados', description: 'Traslados de stock entre áreas o sucursales.', order: 9 },
      { code: 'almacen.salidas', name: 'Salidas de stock', description: 'Registrar salidas manuales de stock.', order: 10 },
      { code: 'almacen.porcionamientos', name: 'Porcionamientos', description: 'Gestionar porcionamientos de insumos.', order: 11 },
      { code: 'almacen.ajustes_inventario', name: 'Ajustes de inventario', description: 'Abrir, editar y cerrar ajustes de inventario.', order: 12 },
      { code: 'almacen.recetas', name: 'Recetas', description: 'Ver y editar recetas vinculadas a productos.', order: 13 },
      { code: 'almacen.kardex', name: 'Kardex', description: 'Ver kardex y movimientos por insumo.', order: 14 },
      { code: 'almacen.descargas_venta', name: 'Descargas por venta', description: 'Ver y procesar descargas automáticas por venta.', order: 15 },
      { code: 'almacen.configuracion', name: 'Configuración de almacén', description: 'Administrar configuración interna del almacén.', order: 16 },
      { code: 'almacen.exportar_insumos', name: 'Exportar insumos', description: 'Descargar el catálogo de insumos en Excel o PDF (p. ej. para el acta de validación).', order: 17 },
    ],
  },
  {
    code: 'administracion',
    name: 'Administración',
    description: 'Sucursales, personal, configuración y permisos.',
    icon: 'Settings',
    order: 7,
    subActions: [
      { code: 'administracion.ver_sucursales', name: 'Ver sucursales', description: 'Listar sucursales del negocio.', order: 1 },
      { code: 'administracion.gestionar_sucursales', name: 'Gestionar sucursales', description: 'Crear y editar sucursales.', order: 2 },
      { code: 'administracion.ver_personal', name: 'Ver personal', description: 'Listar el personal (staff).', order: 3 },
      { code: 'administracion.gestionar_personal', name: 'Gestionar personal', description: 'Crear, editar y eliminar personal.', order: 4 },
      { code: 'administracion.configuracion', name: 'Configuración general', description: 'Configuración general del negocio.', order: 5 },
      { code: 'administracion.metodos_pago', name: 'Métodos de pago', description: 'Administrar métodos de pago aceptados.', order: 6 },
      { code: 'administracion.banners', name: 'Banners', description: 'Gestionar banners publicitarios.', order: 7 },
      { code: 'administracion.redes_sociales', name: 'Redes sociales', description: 'Administrar redes sociales del negocio.', order: 8 },
      { code: 'administracion.rbac', name: 'Roles y permisos', description: 'Gestionar roles y permisos de usuarios.', order: 9 },
      { code: 'administracion.canales_venta', name: 'Canales de venta', description: 'Administrar el catálogo de canales de venta (Salón, Delivery Propio, Rappi, etc).', order: 10 },
      { code: 'administracion.ver_todos_los_pedidos', name: 'Ver todos los pedidos', description: 'Ver todos los pedidos de la sucursal, no solo los generados/cobrados por el usuario.', order: 11 },
      { code: 'administracion.ver_inicio', name: 'Ver inicio', description: 'Ver el panel de inicio con las estadísticas del negocio.', order: 12 },
      { code: 'administracion.impresoras', name: 'Gestionar impresoras', description: 'Crear, editar y eliminar impresoras de la sucursal (uso del implementador).', order: 13 },
      { code: 'administracion.auditoria', name: 'Ver auditoría', description: 'Consultar el registro de auditoría (uso del implementador).', order: 14 },
      { code: 'administracion.parametros', name: 'Parámetros de sucursal', description: 'Ver y editar los parámetros operativos de la sucursal (uso del implementador).', order: 15 },
      { code: 'administracion.ajustes_sistema', name: 'Configuración del sistema', description: 'Acceder a la pantalla de configuración del sistema (uso del implementador).', order: 16 },
      { code: 'administracion.correo_envio', name: 'Correo de envío', description: 'Configurar la cuenta de correo (p. ej. Gmail con contraseña de aplicación) desde la que el sistema envía los reportes del cierre de caja.', order: 17 },
    ],
  },
  {
    code: 'mozo',
    name: 'Mozo',
    description: 'Operaciones del mesero desde la vista operativa.',
    icon: 'ClipboardList',
    order: 8,
    subActions: [
      { code: 'mozo.ver_menu', name: 'Ver menú operativo', description: 'Acceder al menú desde la vista de mozo.', order: 1 },
      { code: 'mozo.ver_mesas', name: 'Ver estado de mesas', description: 'Ver el mapa de mesas y su ocupación.', order: 2 },
      { code: 'mozo.crear_pedido', name: 'Crear pedido', description: 'Tomar un pedido desde la mesa.', order: 3 },
      { code: 'mozo.gestionar_pedido', name: 'Gestionar pedido', description: 'Editar ítems, estado y pago de un pedido activo.', order: 4 },
      { code: 'mozo.cancelar_pedido', name: 'Cancelar pedido', description: 'Cancelar un pedido activo.', order: 5 },
      { code: 'mozo.ver_todas_mesas', name: 'Ver y atender todas las mesas', description: 'Ver y entrar a las mesas de otros mozos aunque la sucursal tenga activado "Meseros solo ven sus mesas" (jefe de mozos).', order: 6 },
    ],
  },
  {
    code: 'seguridad',
    name: 'Seguridad',
    description: 'Autorizaciones sensibles mediante contraseña (el usuario con la acción puede autorizar con su clave).',
    icon: 'ShieldCheck',
    order: 9,
    subActions: [
      { code: 'seguridad.autorizar_eliminar_pedido', name: 'Autorizar eliminar pedidos', description: 'Su contraseña autoriza la eliminación/anulación de un pedido.', order: 1 },
      { code: 'seguridad.autorizar_eliminar_producto', name: 'Autorizar eliminar productos', description: 'Su contraseña autoriza la anulación de un producto ya enviado.', order: 2 },
      { code: 'seguridad.autorizar_cierre_turno', name: 'Autorizar cierre de turno con pedidos abiertos', description: 'Su contraseña autoriza cerrar un turno que aún tiene pedidos abiertos (pasan al siguiente turno).', order: 3 },
      { code: 'seguridad.autorizar_cambiar_forma_pago', name: 'Autorizar cambio de forma de pago', description: 'Su contraseña autoriza cambiar la forma de pago de una venta cobrada (obligatoria si el turno donde se cobró ya cerró; la corrección se registra en el turno abierto de quien la cambia).', order: 4 },
      { code: 'seguridad.autorizar_anular_documento', name: 'Autorizar anular comprobantes', description: 'Su contraseña autoriza anular un comprobante cuando la caja exige contraseña ("Solicitar contraseña para anular comprobantes").', order: 5 },
      { code: 'seguridad.anular_sin_contrasena', name: 'Anular sin contraseña de supervisor', description: 'Anula comprobantes, pedidos y productos sin escribir contraseña aunque la caja la exija (gerente o cajero de confianza).', order: 6 },
      { code: 'seguridad.autorizar_cortesia', name: 'Autorizar cortesías', description: 'Su contraseña autoriza dar una cortesía (pedido completo o producto).', order: 7 },
      { code: 'seguridad.cortesia_sin_contrasena', name: 'Dar cortesías sin contraseña de supervisor', description: 'Registra cortesías sin escribir la contraseña de un supervisor (gerente).', order: 8 },
      { code: 'seguridad.autorizar_descuento', name: 'Autorizar descuentos', description: 'Su contraseña autoriza aplicar un descuento al pedido.', order: 9 },
      { code: 'seguridad.descuento_sin_contrasena', name: 'Aplicar descuentos sin contraseña de supervisor', description: 'Aplica descuentos sin escribir la contraseña de un supervisor (gerente).', order: 10 },
      { code: 'seguridad.autorizar_reimprimir_comanda', name: 'Autorizar reimpresión de comandas', description: 'Su contraseña autoriza la reimpresión física de comandas en cocina/bar.', order: 11 },
      { code: 'seguridad.reimprimir_comanda_sin_contrasena', name: 'Reimprimir comandas sin contraseña de supervisor', description: 'Reimprime comandas físicas sin escribir la contraseña de un supervisor (gerente).', order: 12 },
      { code: 'seguridad.autorizar_reimprimir_comprobante', name: 'Autorizar reimpresión de comprobantes', description: 'Su PIN o contraseña autoriza la reimpresión de Boletas, Facturas y Tickets ya emitidos.', order: 13 },
      { code: 'seguridad.exonerar_consumo_minimo', name: 'Exonerar consumo mínimo de mesa', description: 'Su PIN o contraseña autoriza cobrar una mesa por debajo de su consumo mínimo configurado.', order: 14 },
    ],
  },
  {
    code: 'reportes',
    name: 'Reportes y Tableros',
    description: 'Tableros en tiempo real y centro unificado de reportes gerenciales, operativos y antifraude.',
    icon: 'BarChart3',
    order: 10,
    subActions: [
      { code: 'reportes.dashboard_ejecutivo', name: 'Tablero ejecutivo multi-sucursal', description: 'Ver el tablero gerencial comparativo entre sucursales y periodos.', order: 1 },
      { code: 'reportes.dashboard_operativo', name: 'Tablero operativo de sede', description: 'Ver ocupación de mesas, semáforo antifraude, alertas de stock y ranking de mozos en vivo.', order: 2 },
      { code: 'reportes.dashboard_kds', name: 'Tablero de producción KDS', description: 'Ver tiempos promedio de despacho por estación y cola pendiente en vivo.', order: 3 },
      { code: 'reportes.ventas_caja', name: 'Reportes de ventas y caja', description: 'Consultar consolidado de ventas por canal/pago, cuentas por cobrar y liquidación de turnos X/Z.', order: 4 },
      { code: 'reportes.productos_rentabilidad', name: 'Paloteo ABC e ingeniería de menú', description: 'Consultar paloteo valorizado ABC y rentabilidad / matriz BCG de platos.', order: 5 },
      { code: 'reportes.productividad_mozos', name: 'Productividad de mozos y propinas', description: 'Consultar ranking de ventas, mesas atendidas, venta sugestiva y liquidación de propinas.', order: 6 },
      { code: 'reportes.auditoria_antifraude', name: 'Auditoría y seguridad antifraude', description: 'Consultar anulaciones pre/post cocina, cortesías/descuentos, reimpresiones de pre-cuenta y anomalías de caja.', order: 7 },
      { code: 'reportes.costos_inventario', name: 'Costos, kardex y teórico vs. real', description: 'Consultar kardex valorizado, desviación teórico vs. real, mermas y vencimientos.', order: 8 },
      { code: 'reportes.tiempos_cocina', name: 'Tiempos de atención por estación', description: 'Consultar tiempos de preparación y cumplimiento SLA por estación de cocina.', order: 9 },
      { code: 'reportes.exportar', name: 'Exportar reportes (Excel / PDF / 80mm)', description: 'Descargar reportes en Excel/PDF o imprimir resúmenes en térmica de 80mm.', order: 10 },
    ],
  },
  {
    code: 'cxc',
    name: 'Cuentas por Cobrar',
    description: 'Ventas al crédito corporativo, líneas de crédito, cartera por antigüedad y cobro de abonos.',
    icon: 'CreditCard',
    order: 11,
    subActions: [
      { code: 'cxc.ver', name: 'Ver cuentas por cobrar', description: 'Consultar cartera de clientes, antigüedad de saldos y estados de cuenta.', order: 1 },
      { code: 'cxc.vender_credito', name: 'Vender al crédito en POS', description: 'Emitir ventas y facturas al crédito contra la línea aprobada de un cliente.', order: 2 },
      { code: 'cxc.registrar_abono', name: 'Registrar abonos de CxC', description: 'Cobrar amortizaciones parciales o totales ingresando el dinero en caja.', order: 3 },
      { code: 'cxc.gestionar_credito_clientes', name: 'Configurar líneas de crédito', description: 'Habilitar crédito, fijar límites, días de plazo y bloquear cuentas de clientes.', order: 4 },
      { code: 'cxc.anular_abono', name: 'Revertir abonos de CxC', description: 'Revertir un abono registrado restaurando la deuda del cliente y generando reverso en caja.', order: 5 },
    ],
  },
  {
    code: 'reservas',
    name: 'Reservas y Lista de Espera',
    description: 'Libro de reservas de mesas, señas/anticipos vinculados y lista de espera en recepción.',
    icon: 'CalendarCheck',
    order: 12,
    subActions: [
      { code: 'reservas.ver', name: 'Ver reservas y lista de espera', description: 'Consultar el libro diario de reservas, disponibilidad de mesas y cola de espera.', order: 1 },
      { code: 'reservas.gestionar', name: 'Gestionar reservas y waitlist', description: 'Crear, editar, confirmar, sentar clientes (check-in) y gestionar la lista de espera.', order: 2 },
      { code: 'reservas.cancelar', name: 'Cancelar reservas o marcar no-show', description: 'Cancelar reservas existentes o marcar inasistencia (no-show) liberando la mesa.', order: 3 },
    ],
  },
  {
    code: 'delivery',
    name: 'Delivery Pro y Motorizados',
    description: 'Zonas y tarifas de envío, despacho a motorizados, liquidación de efectivo y pedidos programados.',
    icon: 'Bike',
    order: 13,
    subActions: [
      { code: 'delivery.ver', name: 'Ver tablero Delivery Pro', description: 'Consultar tablero de despacho, pedidos programados, zonas y liquidaciones.', order: 1 },
      { code: 'delivery.despachar', name: 'Despachar y asignar motorizados', description: 'Asignar motorizado, entregar fondo de vuelto, marcar entrega y liberar pedidos programados.', order: 2 },
      { code: 'delivery.liquidar', name: 'Liquidar motorizados', description: 'Cerrar rendición de efectivo y cuadre de pedidos entregados por motorizado.', order: 3 },
      { code: 'delivery.zonas', name: 'Gestionar zonas y tarifas de delivery', description: 'Crear, editar y activar zonas de cobertura y tarifas de envío por sucursal.', order: 4 },
    ],
  },
];

// Entra al catálogo, pero ningún rol base lo trae. Gerencia lo marca en su rol.
const UNASSIGNED_PERMISSION_CODES = ['facturacion.ver_registro_ventas'];

const assignableCodes = (codes: string[]) =>
  codes.filter((code) => !UNASSIGNED_PERMISSION_CODES.includes(code));

export const RBAC_ROLES: SeedRole[] = [
  {
    code: 'rol_admin',
    name: 'Administrador',
    description: 'Acceso completo a todos los módulos del tenant.',
    subActionCodes: assignableCodes(RBAC_ACTIONS.flatMap((a) => a.subActions.map((s) => s.code))),
  },
  {
    code: 'rol_admin_local',
    name: 'Administrador del local',
    description: 'Administra el restaurante sin las opciones reservadas al implementador.',
    subActionCodes: assignableCodes(
      RBAC_ACTIONS.flatMap((a) => a.subActions.map((s) => s.code)).filter((code) => !isReservedPermission(code)),
    ),
  },
  {
    code: 'rol_cajero',
    name: 'Cajero',
    description: 'Atiende la caja, ve pedidos y emite comprobantes.',
    subActionCodes: [
      'administracion.ver_inicio',
      'pedidos.ver_lista',
      'pedidos.ver_detalle',
      'pedidos.cambiar_estado_pago',
      'pedidos.transferir',
      'pedidos.mover_mesa',
      'pedidos.unir_mesas',
      'pedidos.hold_fire',
      'pedidos.cambiar_forma_pago',
      'pedidos.cortesia',
      'pedidos.descuento',
      'caja.ver_sesiones',
      'caja.abrir_sesion',
      'caja.cerrar_sesion',
      'caja.registrar_movimiento',
      'caja.abrir_gaveta',
      'caja.ver_anticipos',
      'caja.registrar_anticipo',
      'caja.aplicar_anticipo',
      'cxc.ver',
      'cxc.vender_credito',
      'cxc.registrar_abono',
      'reservas.ver',
      'reservas.gestionar',
      'reservas.cancelar',
      'delivery.ver',
      'delivery.despachar',
      'delivery.liquidar',
      'caja.ver_contabilidad',
      'caja.turnos_multiples',
      'mozo.ver_todas_mesas',
      'facturacion.ver_documentos',
      'facturacion.emitir',
      'facturacion.ver_pdf',
      'reportes.ventas_caja',
    ],
  },
  {
    code: 'rol_cocinero',
    name: 'Cocinero',
    description: 'Solo ve y actualiza el estado de las órdenes en cocina.',
    subActionCodes: [
      'cocina.ver_ordenes',
      'cocina.actualizar_estado',
      'reportes.dashboard_kds',
    ],
  },
  {
    code: 'rol_mozo',
    name: 'Mozo',
    description: 'Opera desde la vista de mesero: toma pedidos y gestiona mesas.',
    subActionCodes: [
      'mozo.ver_menu',
      'mozo.ver_mesas',
      'mozo.crear_pedido',
      'mozo.gestionar_pedido',
      'mozo.cancelar_pedido',
      'pedidos.ver_lista',
      'pedidos.ver_detalle',
      'pedidos.mover_mesa',
      'pedidos.hold_fire',
      'reservas.ver',
    ],
  },
  {
    code: 'rol_jefe_mozo',
    name: 'Jefe de mozos',
    description: 'Mozo que ve y atiende todas las mesas, también las de otros mozos.',
    subActionCodes: [
      'mozo.ver_menu',
      'mozo.ver_mesas',
      'mozo.crear_pedido',
      'mozo.gestionar_pedido',
      'mozo.cancelar_pedido',
      'mozo.ver_todas_mesas',
      'pedidos.ver_lista',
      'pedidos.ver_detalle',
      'pedidos.mover_mesa',
      'pedidos.unir_mesas',
      'pedidos.cambiar_mozo',
      'pedidos.hold_fire',
      'pedidos.operar_otros',
      'reservas.ver',
      'reservas.gestionar',
      'reservas.cancelar',
    ],
  },
  {
    code: 'rol_almacenero',
    name: 'Almacenero',
    description: 'Gestiona insumos, compras, movimientos y kardex.',
    subActionCodes: [
      'administracion.ver_inicio',
      'almacen.ver_insumos',
      'almacen.gestionar_insumos',
      'almacen.ver_proveedores',
      'almacen.gestionar_proveedores',
      'almacen.compras',
      'almacen.requerimientos',
      'almacen.traslados',
      'almacen.salidas',
      'almacen.porcionamientos',
      'almacen.ajustes_inventario',
      'almacen.kardex',
      'reportes.costos_inventario',
    ],
  },
  {
    code: 'rol_contador',
    name: 'Contador',
    description: 'Acceso de solo lectura y exportación a reportes financieros, SUNAT, caja e inventario valorizado.',
    subActionCodes: [
      'administracion.ver_inicio',
      'facturacion.ver_documentos',
      'facturacion.ver_registro_ventas',
      'caja.ver_sesiones',
      'caja.ver_contabilidad',
      'almacen.kardex',
      'reportes.dashboard_ejecutivo',
      'reportes.ventas_caja',
      'reportes.productos_rentabilidad',
      'reportes.costos_inventario',
      'reportes.exportar',
    ],
  },
  {
    code: 'rol_repartidor',
    name: 'Motorizado / Repartidor',
    description: 'Repartidor de delivery propio: consulta sus envíos asignados y confirma entregas.',
    subActionCodes: [
      'delivery.ver',
      'delivery.despachar',
      'pedidos.ver_lista',
      'pedidos.ver_detalle',
    ],
  },
];

// ─────────────────────────────────────────────────────────────
// FASE DE LIMPIEZA OPIONAL (Omitida por defecto para no eliminar datos existentes)
// ─────────────────────────────────────────────────────────────

async function cleanTenantRbac(tenant: { dbName: string; server: { dbHost: string; dbPort: number; dbUser: string; dbPassword: string } }) {
  const host = process.env.DB_HOST_OVERRIDE || tenant.server.dbHost;
  const connStr = `postgres://${encodeURIComponent(tenant.server.dbUser)}:${encodeURIComponent(tenant.server.dbPassword)}@${host}:${tenant.server.dbPort}/${tenant.dbName}`;
  const pool = new Pool({ connectionString: connStr, max: 1 });
  const db = drizzle(pool, { schema: tenantSchema });

  try {
    // Orden respeta FKs: overrides y userRoles antes de roles y catalog
    await db.delete(tenantSchema.userPermissionOverrides);
    await db.delete(tenantSchema.userRoles);
    await db.delete(tenantSchema.rolePermissions);
    await db.delete(tenantSchema.roles);
    await db.delete(tenantSchema.permissionsCatalog);
    console.log(`   ✓ ${tenant.dbName} — tablas RBAC limpias`);
  } finally {
    await pool.end();
  }
}

async function cleanMasterRbac() {
  // Orden respeta FKs
  await masterDb.delete(tenantFeatureGrants);
  await masterDb.delete(tenantRoleGrants);
  await masterDb.delete(baseRolePermissions);
  await masterDb.delete(baseRoles);
  await masterDb.delete(subActions);
  await masterDb.delete(actions);
  console.log('   ✓ Tablas RBAC del master limpias');
}

// ─────────────────────────────────────────────────────────────
// FASE DE SIEMBRA DE DATOS RBAC (Incremental / Idempotente)
// ─────────────────────────────────────────────────────────────

type SeedResult = {
  subActionIdByCode: Map<string, number>;
  roleIdByCode: Map<string, number>;
  createdSubActionIds: number[];
  createdRoleIds: number[];
};

// Por defecto solo se otorga a los tenants (y a los roles base) lo que se crea en esta
// ejecución: así no se re-otorga lo que el super admin quitó a un tenant o a un rol base.
// Con --grant-all se vuelve al comportamiento anterior (otorgar todo a todos).
const GRANT_ALL = process.argv.includes('--grant-all');
// Recuperación sin --grant-all: --grant=codigo1,codigo2 vuelve a otorgar (y sincronizar) solo esos
// permisos a todos los tenants y a los roles base que los definen. Útil si una ejecución falló a mitad.
const GRANT_CODES = (process.argv.find((a) => a.startsWith('--grant='))?.slice('--grant='.length) ?? '')
  .split(',').map((c) => c.trim()).filter(Boolean);

async function seedRbacData(): Promise<SeedResult> {
  const subActionIdByCode = new Map<string, number>();
  const roleIdByCode = new Map<string, number>();
  const createdSubActionIds: number[] = [];
  const createdRoleIds: number[] = [];

  let createdActionsCount = 0;
  let existingActionsCount = 0;
  let createdSubActionsCount = 0;
  let existingSubActionsCount = 0;

  // Actions + sub-actions
  for (const actionSeed of RBAC_ACTIONS) {
    let [existingAction] = await masterDb
      .select()
      .from(actions)
      .where(eq(actions.code, actionSeed.code));

    if (!existingAction) {
      [existingAction] = await masterDb
        .insert(actions)
        .values({
          code: actionSeed.code,
          name: actionSeed.name,
          description: actionSeed.description,
          icon: actionSeed.icon,
          order: actionSeed.order,
          isActive: true,
        })
        .returning();
      createdActionsCount++;
    } else {
      existingActionsCount++;
    }

    for (const subSeed of actionSeed.subActions) {
      let [existingSub] = await masterDb
        .select()
        .from(subActions)
        .where(eq(subActions.code, subSeed.code));

      if (!existingSub) {
        [existingSub] = await masterDb
          .insert(subActions)
          .values({
            actionId: existingAction.id,
            code: subSeed.code,
            name: subSeed.name,
            description: subSeed.description,
            order: subSeed.order,
            isActive: true,
          })
          .returning();
        createdSubActionsCount++;
        createdSubActionIds.push(existingSub.id);
      } else {
        existingSubActionsCount++;
      }

      subActionIdByCode.set(subSeed.code, existingSub.id);
    }
  }

  console.log(`   ✓ Acciones: ${createdActionsCount} creadas, ${existingActionsCount} ya existían`);
  console.log(`   ✓ Sub-acciones: ${createdSubActionsCount} creadas, ${existingSubActionsCount} ya existían`);

  const unknownCodes = GRANT_CODES.filter((code) => !subActionIdByCode.has(code));
  if (unknownCodes.length > 0) throw new Error(`--grant con códigos inexistentes: ${unknownCodes.join(', ')}`);
  const grantCodeIds = new Set(GRANT_CODES.map((code) => subActionIdByCode.get(code)!));

  let createdRolesCount = 0;
  let existingRolesCount = 0;

  // Base roles + permisos
  for (const roleSeed of RBAC_ROLES) {
    let [existingRole] = await masterDb
      .select()
      .from(baseRoles)
      .where(eq(baseRoles.code, roleSeed.code));

    if (!existingRole) {
      [existingRole] = await masterDb
        .insert(baseRoles)
        .values({
          code: roleSeed.code,
          name: roleSeed.name,
          description: roleSeed.description,
          isActive: true,
        })
        .returning();
      createdRolesCount++;
      createdRoleIds.push(existingRole.id);
    } else {
      existingRolesCount++;
    }

    roleIdByCode.set(roleSeed.code, existingRole.id);

    const isNewRole = createdRoleIds.includes(existingRole.id);
    const permRows = roleSeed.subActionCodes
      .map((code) => subActionIdByCode.get(code))
      .filter((id): id is number => id !== undefined)
      .filter((id) => GRANT_ALL || isNewRole || createdSubActionIds.includes(id) || grantCodeIds.has(id))
      .map((subActionId) => ({ baseRoleId: existingRole.id, subActionId }));

    if (permRows.length > 0) {
      await masterDb.insert(baseRolePermissions).values(permRows).onConflictDoNothing();
    }
  }

  console.log(`   ✓ Roles base: ${createdRolesCount} creados, ${existingRolesCount} ya existían`);

  return {
    subActionIdByCode,
    roleIdByCode,
    createdSubActionIds: [...new Set([...createdSubActionIds, ...grantCodeIds])],
    createdRoleIds,
  };
}

// ─────────────────────────────────────────────────────────────
// FASE DE GRANTS Y SYNC: Otorgar todo a los tenants + sync
// ─────────────────────────────────────────────────────────────

async function grantAndSyncAllTenants(seed: SeedResult) {
  const allTenants = await masterDb.select({ id: tenants.id, name: tenants.name }).from(tenants);

  if (allTenants.length === 0) {
    console.log('   ℹ️  No hay tenants registrados — grants omitidos');
    return;
  }

  const allSubActions = GRANT_ALL
    ? await masterDb.select({ id: subActions.id }).from(subActions)
    : seed.createdSubActionIds.map((id) => ({ id }));
  const allBaseRoles = GRANT_ALL
    ? await masterDb.select({ id: baseRoles.id }).from(baseRoles)
    : seed.createdRoleIds.map((id) => ({ id }));
  console.log(GRANT_ALL
    ? '   ⚠️  --grant-all: se otorgan TODAS las sub-acciones y roles base a todos los tenants'
    : `   ℹ️  Se otorgan solo los nuevos: ${allSubActions.length} sub-acciones y ${allBaseRoles.length} roles base`);

  // Un tenant que falla (p. ej. su BD no responde) no detiene a los demás
  const failed: string[] = [];
  for (const tenant of allTenants) {
    try {
      // Feature grants (todas las sub-acciones)
      if (allSubActions.length > 0) {
        await masterDb
          .insert(tenantFeatureGrants)
          .values(allSubActions.map((sa) => ({ tenantId: tenant.id, subActionId: sa.id })))
          .onConflictDoNothing();
      }

      // Role grants (todos los roles base)
      if (allBaseRoles.length > 0) {
        await masterDb
          .insert(tenantRoleGrants)
          .values(allBaseRoles.map((br) => ({ tenantId: tenant.id, baseRoleId: br.id })))
          .onConflictDoNothing();
      }

      // Sync hacia la BD del tenant
      await fullSyncTenant(tenant.id);
      console.log(`   ✓ Tenant "${tenant.name}" — grants y sync completados`);
    } catch (error: any) {
      failed.push(tenant.name);
      console.error(`   ❌ Tenant "${tenant.name}" — falló: ${error?.message || error}`);
    }
  }

  if (failed.length > 0) {
    const codeById = new Map([...seed.subActionIdByCode].map(([code, id]) => [id, code]));
    const codes = allSubActions.map((sa) => codeById.get(sa.id)).filter(Boolean).join(',');
    console.error(`\n   ⚠️  ${failed.length} tenant(s) sin completar: ${failed.join(', ')}`);
    if (!GRANT_ALL && codes) {
      console.error(`   Para reintentar sin re-otorgar lo revocado: bun run src/scripts/seed-master-rbac.ts --grant=${codes}`);
    }
    throw new Error('Algunos tenants no se sincronizaron');
  }
}

// ─────────────────────────────────────────────────────────────
// ENTRY POINT
// ─────────────────────────────────────────────────────────────

async function run() {
  console.log('\n🚀 [RBAC SEED] Iniciando siembra/sincronización incremental de RBAC...\n');

  try {
    // FASE 1: Verificar e insertar nuevas acciones, sub-acciones y roles sin borrar existentes
    console.log('✍️  Fase 1 — Sincronizando acciones, sub-acciones y roles base...');
    const seed = await seedRbacData();
    console.log();

    // FASE 2: Otorgar grants a tenants y sincronizar BDs locales
    console.log('🔗 Fase 2 — Otorgando nuevos grants y sincronizando tenants...');
    await grantAndSyncAllTenants(seed);
    console.log();

    console.log('✅ [RBAC SEED] Sincronización completada con éxito.');
    console.log('   Los registros existentes se preservaron y los nuevos fueron añadidos.\n');
    process.exit(0);
  } catch (error: any) {
    console.error('\n❌ [RBAC SEED] Error:', error?.message || error);
    process.exit(1);
  }
}

// Solo al ejecutarlo directamente: rbac-add-missing.ts importa RBAC_ACTIONS y RBAC_ROLES.
if (process.argv[1]?.endsWith('seed-master-rbac.ts')) run();
