/**
 * Seed the paywall price catalogue (`PaywallProduct`).
 *
 * Idempotent: running it more than once updates the existing rows instead of
 * creating duplicates. Prices come from the environment defaults in
 * `src/Config/index.js`, so changing `PAYWALL_*_RUPEES` and re-running this
 * script updates the catalogue.
 *
 * Usage:
 *   npm run seed:paywall
 *   PAYWALL_JOB_CONTACT_RUPEES=25 npm run seed:paywall
 */
import { connectDB, disconnectDB } from '../src/Config/db.js';
import { config } from '../src/Config/index.js';
import { PaywallProduct } from '../src/models/index.js';

const rupeesToPaise = (rupees) => Math.round(Number(rupees) * 100);

const products = [
  {
    code: 'JOB_APPLICATION_CONTACT',
    name: 'Job applicant contact unlock',
    description: 'Reveals phone, email and social links for one job application.',
    price_paise: rupeesToPaise(config.paywall.jobContactRupees),
  },
  {
    code: 'LEAD_CONTACT',
    name: 'Salon lead contact unlock',
    description: 'Reveals the phone number of one salon lead.',
    price_paise: rupeesToPaise(config.paywall.leadContactRupees),
  },
  {
    code: 'EMPLOYEE_LEAD_CONTACT',
    name: 'Employee lead contact unlock',
    description: 'Reveals the phone number of one employee lead.',
    price_paise: rupeesToPaise(config.paywall.employeeLeadContactRupees),
  },
  {
    code: 'EMPLOYEE_PROFILE_CONTACT',
    name: 'Employee profile contact unlock',
    description: 'Reveals phone, email and social links for one employee profile.',
    price_paise: rupeesToPaise(config.paywall.employeeLeadContactRupees),
  },
  {
    code: 'SALON_PROFILE_CONTACT',
    name: 'Salon profile contact unlock',
    description: 'Reveals phone, email and social links for one salon profile.',
    price_paise: rupeesToPaise(config.paywall.employeeLeadContactRupees),
  },
  {
    code: 'FEATURED_JOB',
    name: 'Featured job posting',
    description: `Pins a job above organic listings for ${config.paywall.featuredJobDays} days.`,
    price_paise: rupeesToPaise(config.paywall.featuredJobRupees),
  },
  {
    code: 'TRAINING_VIDEO',
    name: 'Training video unlock (fallback)',
    description: 'Fallback only — each video uses its own price/plan when set.',
    price_paise: rupeesToPaise(config.paywall.trainingVideoRupees),
  },
  {
    code: 'JOB_POSTING',
    name: 'Job posting fee',
    description: 'Publishes one job posting to candidates.',
    price_paise: rupeesToPaise(config.paywall.jobPostingRupees),
  },
];

const run = async () => {
  await connectDB();
  try {
    for (const product of products) {
      const result = await PaywallProduct.updateOne(
        { code: product.code },
        { $set: { ...product, currency: 'INR', is_active: true } },
        { upsert: true }
      );
      const action = result.upsertedCount > 0 ? 'created' : 'updated';
      console.log(`${action.padEnd(7)} ${product.code} → ₹${(product.price_paise / 100).toFixed(2)}`);
    }
    console.log(`\nPaywall catalogue seeded (${products.length} products).`);
  } finally {
    await disconnectDB();
  }
};

run().catch((error) => {
  console.error('Paywall seed failed:', error);
  process.exit(1);
});
