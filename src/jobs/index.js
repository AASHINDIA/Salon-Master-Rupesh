import { startOutboxProcessor } from './outbox.js';
import { startReconciliationJob } from './reconcile.js';
import { startHoldExpiryJob } from './hold-expiry.js';
import { startCompensationJob } from './compensation.js';
import { startTrainingOrderExpiryJob } from './training-order-expiry.js';
import { logger } from '../core/logger.js';

/**
 * Start all background jobs
 */
export const startAllJobs = async () => {
  try {
    // Start outbox processor (in-memory)
    startOutboxProcessor();
    logger.info('Outbox processor started');
    
    // Start reconciliation job
    startReconciliationJob();
    logger.info('Reconciliation job started');
    
    // Start hold expiry job
    startHoldExpiryJob();
    logger.info('Hold expiry job started');
    
    // Start compensation job
    startCompensationJob();
    logger.info('Compensation job started');

    // Start training order expiry + refund retry job
    startTrainingOrderExpiryJob();
    logger.info('Training order expiry job started');

    logger.info('All background jobs started successfully');
  } catch (error) {
    logger.error({ err: error }, 'Failed to start background jobs');
    throw error;
  }
};