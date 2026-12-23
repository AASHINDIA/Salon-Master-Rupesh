import client from 'prom-client';

// Create a Registry which registers the metrics
export const register = new client.Registry();

// Add default metrics (CPU, memory, etc.)
client.collectDefaultMetrics({ register });

// Custom metrics
export const httpRequestDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5],
  registers: [register],
});

export const httpRequestTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});

export const walletBalance = new client.Gauge({
  name: 'wallet_balance_paise',
  help: 'Current wallet balance in paise',
  labelNames: ['user_id', 'wallet_id'],
  registers: [register],
});

export const walletOperations = new client.Counter({
  name: 'wallet_operations_total',
  help: 'Total number of wallet operations',
  labelNames: ['operation', 'status'],
  registers: [register],
});

export const paymentOrders = new client.Counter({
  name: 'payment_orders_total',
  help: 'Total number of payment orders',
  labelNames: ['status'],
  registers: [register],
});

export const transactionDuration = new client.Histogram({
  name: 'transaction_duration_seconds',
  help: 'Duration of wallet transactions in seconds',
  labelNames: ['type', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5],
  registers: [register],
});

export const outboxQueueSize = new client.Gauge({
  name: 'outbox_queue_size',
  help: 'Number of pending outbox entries',
  registers: [register],
});

export const activeHolds = new client.Gauge({
  name: 'active_holds_count',
  help: 'Number of active holds',
  registers: [register],
});

export const reconciliationErrors = new client.Counter({
  name: 'reconciliation_errors_total',
  help: 'Total number of reconciliation errors',
  registers: [register],
});

export const otpSendAttempts = new client.Counter({
  name: 'otp_send_attempts_total',
  help: 'Total OTP send attempts by purpose and result',
  labelNames: ['purpose', 'result'],
  registers: [register],
});

export const otpBlockedTotal = new client.Counter({
  name: 'otp_blocked_total',
  help: 'Total OTP send requests rejected because a phone or IP is blocked',
  labelNames: ['scope'],
  registers: [register],
});

// Middleware to collect HTTP metrics
export const metricsMiddleware = (req, res, next) => {
  const start = Date.now();
  
  res.on('finish', () => {
    const duration = (Date.now() - start) / 1000;
    const route = req.route?.path || req.path;
    
    httpRequestDuration.observe({ method: req.method, route, status_code: res.statusCode }, duration);
    httpRequestTotal.inc({ method: req.method, route, status_code: res.statusCode });
  });
  
  next();
};

// Metrics endpoint
export const metricsEndpoint = async (req, res) => {
  try {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (error) {
    res.status(500).end(error.message);
  }
};

export default { register, metricsMiddleware, metricsEndpoint };