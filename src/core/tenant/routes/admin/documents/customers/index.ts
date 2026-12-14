import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import * as customers from '../../../../controllers/admin/documents/customers.controller';
import { getCustomerHistoryController } from '../../../../controllers/admin/documents/customer-history.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

routes.get('/', customers.searchCustomersController);
routes.post('/', customers.createCustomerController);
routes.post('/credit-from-tax-profile', requirePermission('cxc', 'cxc.gestionar_credito_clientes'), customers.enableCreditFromTaxProfileController);
routes.get('/:id', customers.getCustomerController);
routes.get('/:id/history', getCustomerHistoryController);
routes.patch('/:id', customers.updateCustomerController);
routes.patch('/:id/credit', requirePermission('cxc', 'cxc.gestionar_credito_clientes'), customers.updateCustomerCreditController);

routes.post('/:id/contacts', customers.addContactController);
routes.delete('/:id/contacts/:contactId', customers.deleteContactController);

routes.post('/:id/addresses', customers.addAddressController);
routes.delete('/:id/addresses/:addressId', customers.deleteAddressController);

export default routes;
