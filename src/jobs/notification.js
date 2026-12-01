import { startOutboxWorker } from './outbox.js';
import { logger } from '../core/logger.js';

export const startWorker = async () => {
  try {
    const worker = await startOutboxWorker();
    logger.info('Outbox worker started');
    return worker;
  } catch (error) {
    logger.error({ err: error }, 'Failed to start outbox worker');
    throw error;
  }
};