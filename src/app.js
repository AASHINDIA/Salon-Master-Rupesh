import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { errorHandler } from './Middlewares/errorHandler.js';
import { authenticate } from './core/auth.js';
import { rateLimiter } from './Middlewares/rateLimit.js';
import { walletRateLimiter } from './Middlewares/rateLimit.js';
import { rawBody } from './Middlewares/rawBody.js';
import { logger } from './core/logger.js';
import { metricsMiddleware } from './monitoring/metrics.js';

// Import routes
import walletRoutes from './modules/wallet/routes.js';
import paymentRoutes from './modules/payment/routes.js';
import transactionRoutes from './modules/transaction/routes.js';
import notificationRoutes from './modules/notification/routes.js';
import adminRoutes from './modules/admin/routes.js';
import docsRoutes from './docs/routes.js';
import monitoringRoutes from './monitoring/routes.js';

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Metrics middleware (before auth to capture all requests)
app.use(metricsMiddleware);

// Middleware
app.use(authenticate);
app.use(rateLimiter());
app.use(walletRateLimiter);
app.use(rawBody);

// Health check
app.get('/healthz', (req, res) => {
  res.json({ success: true, status: 'ok' });
});

// Monitoring endpoints (public - no auth required for Prometheus)
app.use('/api/monitoring', monitoringRoutes);

// API Documentation (public - no auth required)
app.use('/api/docs', docsRoutes);

// API routes
app.use('/api/v1/wallet', walletRoutes);
app.use('/api/v1/payment', paymentRoutes);
app.use('/api/v1/transactions', transactionRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/admin', adminRoutes);

// Error handling
app.use(errorHandler);

export default app;