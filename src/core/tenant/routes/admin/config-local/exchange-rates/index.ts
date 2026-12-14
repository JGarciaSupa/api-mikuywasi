import { Hono } from 'hono';
import { authMiddleware } from '../../../../middleware/auth.middleware';
import {
  validateCreateExchangeRate,
  validateUpdateExchangeRate
} from '../../../../validations/admin/config-local/exchange-rate.validation';
import {
  createExchangeRateController,
  deleteExchangeRateController,
  getAllExchangeRatesController,
  getExchangeRateByIdController,
  updateExchangeRateController,
  getSunatExchangeRateController
} from '../../../../controllers/admin/config-local/exchange-rate.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

routes.get('/', getAllExchangeRatesController);
// Antes de '/:id' para que 'sunat' no se tome como id
routes.get('/sunat', getSunatExchangeRateController);
routes.get('/:id', getExchangeRateByIdController);
routes.post('/', validateCreateExchangeRate, createExchangeRateController);
routes.patch('/:id', validateUpdateExchangeRate, updateExchangeRateController);
routes.delete('/:id', deleteExchangeRateController);

export default routes;
