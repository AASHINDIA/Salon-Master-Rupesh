/**
 * Backfill the job-posting paywall fields for jobs created before the paywall.
 *
 * Existing live jobs are marked as paid (method LEGACY, amount 0) so the new
 * public listing filter keeps showing them. Safe to run more than once: only
 * documents without `payment_status` are touched.
 *
 * Usage:
 *   node scripts/backfill-job-posting-payments.js
 *   node scripts/backfill-job-posting-payments.js --dry-run
 */
import { connectDB, disconnectDB } from '../src/Config/db.js';
import JobPosting from '../src/Modal/JOB/JobPosting.js';

const dryRun = process.argv.includes('--dry-run');

const filter = {
  $or: [
    { payment_status: { $exists: false } },
    { payment_status: null },
  ],
};

const run = async () => {
  await connectDB();
  try {
    const pending = await JobPosting.countDocuments(filter);
    console.log(`Job postings without payment_status: ${pending}`);

    if (dryRun) {
      console.log('Dry run — no documents changed.');
      return;
    }
    if (pending === 0) {
      console.log('Nothing to backfill.');
      return;
    }

    const result = await JobPosting.collection.updateMany(filter, [
      {
        $set: {
          payment_status: 'PAID',
          posted_at: { $ifNull: ['$posted_date', '$createdAt'] },
          payment: {
            method: 'LEGACY',
            amount_paise: 0,
            currency: 'INR',
            status: 'PAID',
            paid_at: { $ifNull: ['$posted_date', '$createdAt'] },
          },
        },
      },
    ]);

    console.log(`Backfilled ${result.modifiedCount} job posting(s) as LEGACY/PAID.`);
  } finally {
    await disconnectDB();
  }
};

run().catch((error) => {
  console.error('Job posting payment backfill failed:', error);
  process.exit(1);
});
