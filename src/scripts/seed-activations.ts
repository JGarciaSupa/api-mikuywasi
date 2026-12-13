import 'dotenv/config';
import { masterDb } from '../db';
import { activations } from '../db/master/schema';
import { sql } from 'drizzle-orm';

const activationsData = [
	{
		id: 1,
		code: "ORDER_PRODUCT_DELETE_REASON_CATALOG",
		name: "Usar listado de motivos al eliminar un producto del pedido",
		description: "Al eliminar un producto del pedido, el usuario deberá seleccionar un motivo del listado configurado. Si está desactivado, podrá ingresar un motivo libre.",
		category: "Pedidos",
		defaultEnabled: false,
		order: 1,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 2,
		code: "ORDER_DELETE_REASON_CATALOG",
		name: "Usar listado de motivos al eliminar un pedido",
		description: "Al eliminar un pedido, el usuario deberá seleccionar un motivo del listado configurado. Si está desactivado, podrá ingresar un motivo libre.",
		category: "Pedidos",
		defaultEnabled: false,
		order: 2,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 3,
		code: "ENABLE_ORDER_TRANSFER",
		name: "Activar transferencias (importar pedidos)",
		description: "Permite importar pedidos mediante el proceso de transferencias.",
		category: "Pedidos",
		defaultEnabled: false,
		order: 3,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 4,
		code: "ALLOW_CHANGE_ORDER_TYPE",
		name: "Permitir modificar el tipo de pedido",
		description: "Permite cambiar el tipo de pedido durante su gestión.",
		category: "Pedidos",
		defaultEnabled: false,
		order: 4,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 5,
		code: "ALLOW_SPLIT_PRODUCT",
		name: "Permitir desglosar productos en dos partes",
		description: "Permite dividir un producto en dos partes al registrarlo en un pedido.",
		category: "Pedidos",
		defaultEnabled: false,
		order: 5,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 14,
		code: "ENABLE_TABLE_MOVE",
		name: "Mover pedidos entre mesas",
		description: "Permite mover un pedido completo o productos seleccionados de una mesa a otra (fusiona si la mesa destino ya tiene pedido).",
		category: "Pedidos",
		defaultEnabled: false,
		order: 6,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 6,
		code: "PASSWORD_DELETE_ORDER",
		name: "Solicitar contraseña para eliminar pedidos",
		description: "Requiere una contraseña para eliminar un pedido.",
		category: "Seguridad",
		defaultEnabled: false,
		order: 1,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 7,
		code: "PASSWORD_DELETE_PRODUCT",
		name: "Solicitar contraseña para eliminar productos",
		description: "Requiere una contraseña para eliminar un producto de un pedido.",
		category: "Seguridad",
		defaultEnabled: false,
		order: 2,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 8,
		code: "password_close_shift",
		name: "Solicitar contraseña al cerrar el turno",
		description: "Requiere una contraseña para realizar el cierre de turno.",
		category: "Seguridad",
		defaultEnabled: false,
		order: 3,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 9,
		code: "print_prebill_footer_image",
		name: "Imprimir imagen en el pie de la precuenta",
		description: "Imprime el logotipo o imagen configurada en el pie de la precuenta.",
		category: "Precuentas",
		defaultEnabled: false,
		order: 3,
		isActive: true,
		module: "impresion"
	},
	{
		id: 10,
		code: "PRINT_CUSTOMER_HEADER",
		name: "Imprimir datos del cliente en la cabecera del documento",
		description: "Incluye los datos del cliente en la cabecera del documento impreso.",
		category: "Documentos",
		defaultEnabled: false,
		order: 5,
		isActive: true,
		module: "impresion"
	},
	{
		id: 13,
		code: "PRINT_DISCOUNT_REASON",
		name: "Imprimir motivo del descuento en los documentos",
		description: "Muestra el motivo del descuento en los documentos impresos.",
		category: "Documentos",
		defaultEnabled: false,
		order: 0,
		isActive: true,
		module: "impresion"
	},
	{
		id: 11,
		code: "PRINT_PREBILL_NOTES",
		name: "Imprimir observaciones en la precuenta",
		description: "Incluye las observaciones del pedido en la impresión de la precuenta.",
		category: "Precuentas",
		defaultEnabled: false,
		order: 1,
		isActive: true,
		module: "impresion"
	},
	{
		id: 12,
		code: "PRINT_PREBILL_HEADER_IMAGE",
		name: "Imprimir imagen en la cabecera de la precuenta",
		description: null,
		category: "Precuentas",
		defaultEnabled: false,
		order: 2,
		isActive: true,
		module: "impresion"
	},
	{
		id: 13,
		code: "print_valued_courtesies",
		name: "Imprimir cortesías valorizadas",
		description: "Muestra el valor económico de las cortesías en los documentos impresos.",
		category: "Otros documentos",
		defaultEnabled: false,
		order: 6,
		isActive: true,
		module: "impresion"
	},
	{
		id: 14,
		code: "PASSWORD_VOID_DOCUMENT",
		name: "Solicitar contraseña para anular comprobantes",
		description: "Requiere contraseña de supervisor para anular un comprobante de pago.",
		category: "Seguridad",
		defaultEnabled: false,
		order: 4,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 15,
		code: "PASSWORD_CHANGE_PAYMENT_METHOD",
		name: "Solicitar contraseña para cambiar forma de pago",
		description: "Requiere contraseña de supervisor para cambiar la forma de pago de una venta.",
		category: "Seguridad",
		defaultEnabled: false,
		order: 5,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 16,
		code: "CLOSE_AUTO_PRINT_REPORTS",
		name: "Impresión automática al cerrar el turno",
		description: "Al imprimir el cierre, saca el arqueo, el paloteo de producción y las anulaciones en la impresora de reportes de la caja, sin preguntar.",
		category: "Cierre de turno",
		defaultEnabled: false,
		order: 1,
		isActive: true,
		module: "impresion"
	},
	{
		id: 17,
		code: "CLOSE_BLIND_COUNT",
		name: "Cierre a ciegas",
		description: "Al cerrar el turno, el cajero escribe el efectivo y lo cobrado con cada tarjeta o medio de pago sin ver lo registrado en el sistema. Apagado: se declara tal cual lo registrado.",
		category: "Cierre de turno",
		defaultEnabled: false,
		order: 2,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 18,
		code: "PASSWORD_REPRINT_COMANDA",
		name: "Solicitar autorización para reimprimir comandas",
		description: "Requiere autorización de supervisor (contraseña o código remoto por WhatsApp) para reimprimir comandas físicas en cocina/bar.",
		category: "Seguridad",
		defaultEnabled: true,
		order: 6,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 19,
		code: "COMANDA_REPRINT_REASON_CATALOG",
		name: "Usar listado de motivos al reimprimir comandas",
		description: "Al reimprimir una comanda, el usuario deberá seleccionar un motivo del catálogo configurado. Si está desactivado, ingresará un motivo libre obligatorio.",
		category: "Pedidos",
		defaultEnabled: false,
		order: 7,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 20,
		code: "ENABLE_DRAWER_OPEN_WITHOUT_SALE",
		name: "Permitir abrir gaveta sin venta (auditado)",
		description: "Habilita el botón para abrir el cajón de efectivo sin realizar una venta cuando la impresora de caja tiene gaveta activa. Queda registrado en auditoría.",
		category: "Seguridad",
		defaultEnabled: false,
		order: 7,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 21,
		code: "PASSWORD_DRAWER_OPEN",
		name: "Solicitar contraseña para abrir gaveta sin venta",
		description: "Requiere autorización de supervisor al abrir la gaveta de efectivo sin venta.",
		category: "Seguridad",
		defaultEnabled: true,
		order: 8,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 22,
		code: "DRAWER_OPEN_ONLY_ON_CASH",
		name: "Abrir gaveta solo en cobros con efectivo",
		description: "Cuando la impresora tiene gaveta activa, dispara la apertura automática únicamente si el cobro incluye efectivo (evita abrir en pagos 100% digitales).",
		category: "Caja",
		defaultEnabled: true,
		order: 1,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 23,
		code: "ENABLE_CUSTOMER_ADVANCES",
		name: "Habilitar módulo de Anticipos (adelantos y señas)",
		description: "Permite registrar anticipos de clientes en caja, emitir recibo ANT y cruzar el saldo al cobrar en POS sin duplicar ingresos en caja.",
		category: "Caja",
		defaultEnabled: false,
		order: 2,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 24,
		code: "PASSWORD_REFUND_ADVANCE",
		name: "Solicitar contraseña para devolver o anular anticipos",
		description: "Exige contraseña de supervisor al devolver saldo de un anticipo o anularlo.",
		category: "Seguridad",
		defaultEnabled: true,
		order: 9,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 25,
		code: "ENABLE_ACCOUNTS_RECEIVABLE",
		name: "Habilitar Cuentas por Cobrar y Ventas al Crédito",
		description: "Permite vender al crédito a clientes con línea aprobada, emitir Facturas al Crédito SUNAT con cuotas y cobrar abonos en caja.",
		category: "Caja",
		defaultEnabled: false,
		order: 3,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 26,
		code: "BLOCK_CREDIT_ON_OVERDUE",
		name: "Bloquear ventas al crédito con cuotas vencidas",
		description: "Impide emitir nuevas ventas al crédito a un cliente mientras tenga cuentas por cobrar vencidas.",
		category: "Seguridad",
		defaultEnabled: true,
		order: 10,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 27,
		code: "PASSWORD_REVERSE_AR_PAYMENT",
		name: "Solicitar contraseña para revertir abonos de CxC",
		description: "Exige contraseña de supervisor al revertir un abono de cuentas por cobrar.",
		category: "Seguridad",
		defaultEnabled: true,
		order: 11,
		isActive: true,
		module: "caja_chica"
	},
	{
		id: 28,
		code: "ENABLE_RESERVATIONS",
		name: "Habilitar módulo de Reservas y Lista de Espera",
		description: "Permite gestionar el libro de reservas de mesas, señas/anticipos vinculados y lista de espera en recepción.",
		category: "Caja",
		defaultEnabled: false,
		order: 4,
		isActive: true,
		module: "caja_chica"
	}
];

async function seedActivations() {
	console.log('🌱 Iniciando seeder de Activaciones...');
	try {
		await masterDb.execute(
			sql`SELECT setval(pg_get_serial_sequence('activations', 'id'), COALESCE((SELECT MAX(id) FROM activations), 0) + 1, false);`
		);
		for (const act of activationsData) {
			const { id: _id, ...data } = act;
			await masterDb
				.insert(activations)
				.values(data)
				.onConflictDoUpdate({
					target: activations.code,
					set: {
						name: data.name,
						description: data.description,
						module: data.module,
						category: data.category,
						defaultEnabled: data.defaultEnabled,
						order: data.order,
						isActive: data.isActive,
					},
				});
		}
		console.log('✅ Activaciones insertadas exitosamente.');
	} catch (error) {
		console.error('❌ Error al insertar activaciones:', error);
	} finally {
		process.exit(0);
	}
}

seedActivations();
