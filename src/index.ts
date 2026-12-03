import { Hono } from 'hono';
import { cors } from 'hono/cors';

import masterRoutes from '@/core/master';
import tenantRoutes from '@/core/tenant';

import { getClientIp } from './utils/ip';
import { healthHandler } from './deploy/health';
// import { initJobs } from './jobs';
import { startWarehouseDailyJob } from './jobs/warehouse-daily';

// Initialize background jobs
// initJobs();

// Almacén: estados de lotes y reposición automática diaria (ver src/jobs/warehouse-daily.ts)
startWarehouseDailyJob();

const app = new Hono();

// Middleware
app.use('*', cors({
  origin: (origin) => origin,
  credentials: true,
}));

// Estado de la API y del último despliegue (Dokploy / healthcheck del contenedor)
app.get('/health', healthHandler);

// Routes
app.route('/api/master', masterRoutes);
app.route('/api', tenantRoutes);

app.get('/', (c) => {
  const ipAddress = getClientIp(c);

  console.log("IP: ", ipAddress);

  return c.json({
    ip: ipAddress,
    version: '2.0.2'
  });
});

const port = process.env.PORT || 3000;

export default {
  port,
  fetch: app.fetch,
};
