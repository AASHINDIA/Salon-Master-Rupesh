import express from 'express';
import mongoose from 'mongoose';
import { metricsEndpoint } from './metrics.js';

const router = express.Router();

// Metrics endpoint (public for Prometheus scraping)
router.get('/metrics', metricsEndpoint);

// Health check endpoint (already exists in app.js, but adding here for completeness)
router.get('/health', (req, res) => {
  res.json({ 
    success: true, 
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
  });
});

// Readiness check
router.get('/ready', (req, res) => {
  if (mongoose.connection.readyState === 1) {
    res.json({ success: true, status: 'ready' });
  } else {
    res.status(503).json({ success: false, status: 'not ready', reason: 'Database not connected' });
  }
});

export default router;
