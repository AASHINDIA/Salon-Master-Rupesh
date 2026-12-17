import { schedule } from 'node-cron';
import { logger } from '../core/logger.js';
import { processTrainingOrderExpiry } from '../services/trainingPayments.js';

/**
 * Training order expiry job - runs every minute.
 *
 * - RESERVED attempts whose Razorpay order was never saved are failed and their
 *   wallet hold is released.
 * - CREATED attempts past expiry (+ grace) are expired and their hold released.
 * - Pending/failed gateway refunds are retried.
 */
export const startTrainingOrderExpiryJob = () => {
    schedule('* * * * *', async () => {
        try {
            const summary = await processTrainingOrderExpiry();
            if (summary.failed || summary.expired || summary.refunds || summary.errors) {
                logger.info(summary, 'Training order expiry job completed');
            }
        } catch (error) {
            logger.error({ err: error }, 'Training order expiry job failed');
        }
    });
};

export default { startTrainingOrderExpiryJob };
