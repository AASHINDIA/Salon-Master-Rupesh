/**
 * One-time repair for wallet holds left locked by older payment-failure or
 * expiry paths.
 *
 * Dry-run (default):
 *   node scripts/release-stuck-training-holds.js
 *
 * Apply:
 *   node scripts/release-stuck-training-holds.js --apply
 *
 * Only orders that are already FAILED/EXPIRED/CANCELLED, old CREATED orders
 * with a recorded failed payment, expired CREATED orders, or stale RESERVED
 * orders are considered. Paid/captured/refunded orders and live checkouts are
 * never touched. Re-running is safe (idempotent release key).
 */
import { connectDB, disconnectDB } from '../src/Config/db.js';
import { repairStuckTrainingHolds } from '../src/services/trainingPayments.js';

const apply = process.argv.includes('--apply');

const run = async () => {
    await connectDB();
    try {
        const summary = await repairStuckTrainingHolds({ apply });
        console.log(JSON.stringify(summary, null, 2));
        if (summary.errors > 0) process.exitCode = 1;
    } finally {
        await disconnectDB();
    }
};

run().catch((error) => {
    console.error('Stuck training hold repair failed:', error);
    process.exitCode = 1;
});
