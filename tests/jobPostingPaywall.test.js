import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';

import MainUser from '../src/Modal/Users/User.js';
import Salon from '../src/Modal/Salon/Salon.js';
import Skill from '../src/Modal/skill/skill.js';
import JobPosting from '../src/Modal/JOB/JobPosting.js';
import {
  Wallet,
  Transaction,
  LedgerEntry,
  Entitlement,
  PaywallProduct,
  JobPostingPayment,
} from '../src/models/index.js';
import { config } from '../src/Config/index.js';
import {
  createJobPosting,
  payJobPostingWithWallet,
  updateJobPosting,
  getAllJobPostings,
  getJobPostingPaymentStatus,
  settleJobPostingRazorpayPayment,
  featureJobPosting,
} from '../src/Controller/JOB/jobPostingController.js';

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

const makeReq = (overrides = {}) => ({
  user: null,
  params: {},
  body: {},
  query: {},
  headers: {},
  ...overrides,
});

describe('job posting paywall', () => {
  const created = {
    users: [],
    wallets: [],
    salons: [],
    skills: [],
    jobs: [],
    products: [],
  };

  let user;
  let salon;
  let skill;
  let wallet;

  const newJobBody = () => ({
    job_title: 'Hair Stylist',
    job_description: 'Experienced stylist needed for a busy salon.',
    required_experience: '1 year',
    salary_type: 'Fixed',
    salary_range: { min: 15000, max: 25000 },
    job_type: 'Full-time',
    skills: [skill._id],
  });

  beforeAll(async () => {
    user = await MainUser.create({
      name: `Paywall Owner ${uuidv4().slice(0, 8)}`,
      email: `${uuidv4()}@example.com`,
      whatsapp_number: `+9197${Math.floor(10000000 + Math.random() * 89999999)}`,
      domain_type: 'salon',
      imported: true,
    });
    created.users.push(user);

    salon = await Salon.create({
      user_id: user._id,
      salon_name: 'Paywall Test Salon',
      address: { country: 'India', state: 'Maharashtra', city: 'Pune' },
    });
    created.salons.push(salon);

    skill = await Skill.create({ skill_name: `Haircut ${uuidv4().slice(0, 6)}` });
    created.skills.push(skill);
  });

  afterAll(async () => {
    const userIds = created.users.map((u) => u._id);
    const walletIds = created.wallets.map((w) => w._id);
    const jobIds = created.jobs.map((j) => j._id);

    if (jobIds.length > 0) {
      await JobPostingPayment.deleteMany({ job_id: { $in: jobIds } });
      await JobPosting.deleteMany({ _id: { $in: jobIds } });
    }
    if (walletIds.length > 0) {
      const txns = await Transaction.find({ walletId: { $in: walletIds } }).select('txnId').lean();
      const txnIds = txns.map((t) => t.txnId);
      if (txnIds.length > 0) await LedgerEntry.deleteMany({ txnId: { $in: txnIds } });
      await Transaction.deleteMany({ walletId: { $in: walletIds } });
      await Wallet.deleteMany({ _id: { $in: walletIds } });
    }
    if (userIds.length > 0) {
      await Entitlement.deleteMany({ owner_id: { $in: userIds } });
      await MainUser.deleteMany({ _id: { $in: userIds } });
    }
    if (created.salons.length > 0) await Salon.deleteMany({ _id: { $in: created.salons.map((s) => s._id) } });
    if (created.skills.length > 0) await Skill.deleteMany({ _id: { $in: created.skills.map((s) => s._id) } });
    if (created.products.length > 0) {
      await PaywallProduct.deleteMany({ _id: { $in: created.products.map((p) => p._id) } });
    }
  });

  const createJob = async () => {
    const req = makeReq({ user, body: newJobBody() });
    const res = makeRes();
    await createJobPosting(req, res);
    if (res.statusCode === 201) created.jobs.push(res.body.data);
    return res;
  };

  test('creates a hidden draft priced from the paywall', async () => {
    const res = await createJob();

    expect(res.statusCode).toBe(201);
    expect(res.body.data.payment_status).toBe('PENDING');
    expect(res.body.data.is_active).toBe(false);
    expect(res.body.data.payment.amount_paise).toBe(config.paywall.jobPostingRupees * 100);
    expect(res.body.payment.methods).toEqual(['WALLET', 'RAZORPAY']);
    expect(res.body.payment.is_published).toBe(false);
    expect(res.body.payment_required).toBe(true);
    expect(res.body.payment.payment_required).toBe(true);
  });

  test('unpaid drafts stay out of the public listing', async () => {
    const draft = created.jobs[0];
    const res = makeRes();

    await getAllJobPostings(makeReq({ query: {} }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.some((job) => String(job._id) === String(draft._id))).toBe(false);
  });

  test('wallet payment fails cleanly when the balance is too low', async () => {
    wallet = await Wallet.create({
      userId: user._id,
      balance: 100,
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });
    created.wallets.push(wallet);

    const draft = created.jobs[0];
    const res = makeRes();
    await payJobPostingWithWallet(makeReq({ user, params: { id: String(draft._id) } }), res);

    expect(res.statusCode).toBe(422);

    const fresh = await JobPosting.findById(draft._id).lean();
    expect(fresh.payment_status).toBe('PENDING');
    expect(fresh.is_active).toBe(false);

    const balance = await Wallet.findById(wallet._id).lean();
    expect(balance.balance).toBe(100);
  });

  test('wallet payment publishes the job and stores the payment', async () => {
    const price = config.paywall.jobPostingRupees * 100;
    await Wallet.updateOne({ _id: wallet._id }, { $set: { balance: price + 5000 } });

    const draft = created.jobs[0];
    const res = makeRes();
    await payJobPostingWithWallet(makeReq({ user, params: { id: String(draft._id) } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.payment_status).toBe('PAID');
    expect(res.body.data.is_active).toBe(true);
    expect(res.body.data.payment.method).toBe('WALLET');
    expect(res.body.data.payment.wallet_txn_id).toBeTruthy();
    expect(res.body.data.payment.entitlement_id).toBeTruthy();

    const record = await JobPostingPayment.findOne({ job_id: draft._id, status: 'PAID' }).lean();
    expect(record).toBeTruthy();
    expect(record.method).toBe('WALLET');
    expect(record.amount_paise).toBe(price);

    const entitlement = await Entitlement.findOne({
      owner_id: user._id,
      resource_type: 'JOB_POSTING',
      resource_id: String(draft._id),
    }).lean();
    expect(entitlement).toBeTruthy();
    expect(entitlement.granted_via).toBe('WALLET');
    expect(entitlement.price_paise).toBe(price);

    const balance = await Wallet.findById(wallet._id).lean();
    expect(balance.balance).toBe(5000);
  });

  test('a wallet retry does not charge or publish twice', async () => {
    const draft = created.jobs[0];
    const before = await Wallet.findById(wallet._id).lean();

    const res = makeRes();
    await payJobPostingWithWallet(makeReq({ user, params: { id: String(draft._id) } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.alreadyPaid).toBe(true);

    const after = await Wallet.findById(wallet._id).lean();
    expect(after.balance).toBe(before.balance);

    const entitlementCount = await Entitlement.countDocuments({
      owner_id: user._id,
      resource_type: 'JOB_POSTING',
      resource_id: String(draft._id),
    });
    expect(entitlementCount).toBe(1);
  });

  test('paid jobs appear in the public listing', async () => {
    const paid = created.jobs[0];
    const res = makeRes();

    await getAllJobPostings(makeReq({ query: {} }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.some((job) => String(job._id) === String(paid._id))).toBe(true);
  });

  test('payment status endpoint exposes price, balance and attempts', async () => {
    const draft = created.jobs[0];
    const res = makeRes();

    await getJobPostingPaymentStatus(makeReq({ user, params: { id: String(draft._id) } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.is_published).toBe(true);
    expect(res.body.data.price_paise).toBe(config.paywall.jobPostingRupees * 100);
    expect(res.body.data.wallet_balance_paise).toBe(5000);
    expect(res.body.data.attempts.length).toBeGreaterThan(0);
  });

  test('an unpaid job cannot be updated', async () => {
    const draftRes = await createJob();
    const draft = draftRes.body.data;

    const res = makeRes();
    await updateJobPosting(
      makeReq({ user, params: { id: String(draft._id) }, body: { vacancy_count: 2 } }),
      res
    );

    expect(res.statusCode).toBe(402);
    expect(res.body.code).toBe('PAYMENT_REQUIRED');
  });

  test('the feature endpoint never publishes an unpaid draft for free', async () => {
    const draftRes = await createJob();
    const draft = draftRes.body.data;
    const before = await Wallet.findById(wallet._id).lean();

    // Balance (₹50) is below the ₹99 posting fee.
    const res = makeRes();
    await featureJobPosting(makeReq({ user, params: { id: String(draft._id) } }), res);

    expect(res.statusCode).toBe(422);

    const after = await Wallet.findById(wallet._id).lean();
    expect(after.balance).toBe(before.balance);

    const stored = await JobPosting.findById(draft._id).lean();
    expect(stored.payment_status).toBe('PENDING');
    expect(stored.is_active).toBe(false);
  });

  test('the feature endpoint publishes and promotes with the single posting fee', async () => {
    const draftRes = await createJob();
    const draft = draftRes.body.data;
    const price = config.paywall.jobPostingRupees * 100;
    await Wallet.updateOne({ _id: wallet._id }, { $set: { balance: price + 5000 } });

    const res = makeRes();
    await featureJobPosting(
      makeReq({ user, params: { id: String(draft._id) }, body: { days: 10 } }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data.payment_status).toBe('PAID');
    expect(res.body.data.is_active).toBe(true);
    expect(res.body.data.is_featured).toBe(true);
    expect(res.body.payment.amount_paise).toBe(price);

    const after = await Wallet.findById(wallet._id).lean();
    expect(after.balance).toBe(5000);

    const record = await JobPostingPayment.findOne({
      job_id: draft._id,
      status: 'PAID',
      method: 'WALLET'
    }).lean();
    expect(record.amount_paise).toBe(price);
  });

  test('the feature endpoint never charges an already published job twice', async () => {
    const paid = created.jobs[0];
    const before = await Wallet.findById(wallet._id).lean();

    const res = makeRes();
    await featureJobPosting(makeReq({ user, params: { id: String(paid._id) } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.alreadyPaid).toBe(true);

    const after = await Wallet.findById(wallet._id).lean();
    expect(after.balance).toBe(before.balance);
  });

  test('a paid job can be edited exactly once', async () => {
    const paid = created.jobs[0];

    const first = makeRes();
    await updateJobPosting(
      makeReq({ user, params: { id: String(paid._id) }, body: { vacancy_count: 3 } }),
      first
    );

    expect(first.statusCode).toBe(200);
    expect(first.body.updates_used).toBe(1);
    expect(first.body.updates_remaining).toBe(0);
    expect(first.body.data.vacancy_count).toBe(3);

    const second = makeRes();
    await updateJobPosting(
      makeReq({ user, params: { id: String(paid._id) }, body: { vacancy_count: 4 } }),
      second
    );

    expect(second.statusCode).toBe(409);
    expect(second.body.code).toBe('EDIT_LIMIT_REACHED');

    const stored = await JobPosting.findById(paid._id).lean();
    expect(stored.vacancy_count).toBe(3);
    expect(stored.updates_used).toBe(1);
    expect(stored.edit_history.length).toBe(1);
  });

  test('the update endpoint ignores payment and visibility fields', async () => {
    // First edit was already used above; a new paid job keeps this test isolated.
    const draftRes = await createJob();
    const draft = draftRes.body.data;

    const price = config.paywall.jobPostingRupees * 100;
    await Wallet.updateOne({ _id: wallet._id }, { $set: { balance: price + 1000 } });

    const payRes = makeRes();
    await payJobPostingWithWallet(makeReq({ user, params: { id: String(draft._id) } }), payRes);
    expect(payRes.statusCode).toBe(200);

    const res = makeRes();
    await updateJobPosting(
      makeReq({
        user,
        params: { id: String(draft._id) },
        body: {
          job_description: 'Updated description after payment.',
          payment_status: 'WAIVED',
          is_featured: true,
          is_active: false,
        },
      }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data.payment_status).toBe('PAID');
    expect(res.body.data.is_featured).toBe(false);
    expect(res.body.data.is_active).toBe(true);
  });

  test('direct Razorpay settlement activates the job exactly once', async () => {
    const draftRes = await createJob();
    const draft = draftRes.body.data;

    const record = await JobPostingPayment.create({
      job_id: draft._id,
      salon_id: salon._id,
      owner_id: user._id,
      method: 'RAZORPAY',
      amount_paise: draft.payment.amount_paise,
      currency: 'INR',
      status: 'CREATED',
      razorpay_order_id: `order_test_${uuidv4().slice(0, 8)}`,
      receipt: 'job_test',
    });

    const paymentEntity = {
      id: `pay_test_${uuidv4().slice(0, 8)}`,
      order_id: record.razorpay_order_id,
      amount: record.amount_paise,
      status: 'captured',
    };

    const first = await settleJobPostingRazorpayPayment({
      orderId: record.razorpay_order_id,
      paymentId: paymentEntity.id,
      paymentEntity,
    });
    expect(first.alreadyProcessed).toBe(false);

    const paidJob = await JobPosting.findById(draft._id).lean();
    expect(paidJob.payment_status).toBe('PAID');
    expect(paidJob.is_active).toBe(true);
    expect(paidJob.payment.method).toBe('RAZORPAY');
    expect(paidJob.payment.razorpay_payment_id).toBe(paymentEntity.id);

    const second = await settleJobPostingRazorpayPayment({
      orderId: record.razorpay_order_id,
      paymentId: paymentEntity.id,
      paymentEntity,
    });
    expect(second.alreadyProcessed).toBe(true);

    const entitlementCount = await Entitlement.countDocuments({
      owner_id: user._id,
      resource_type: 'JOB_POSTING',
      resource_id: String(draft._id),
    });
    expect(entitlementCount).toBe(1);

    const storedRecord = await JobPostingPayment.findById(record._id).lean();
    expect(storedRecord.status).toBe('PAID');
    expect(storedRecord.razorpay_payment_id).toBe(paymentEntity.id);
  });

  test('the DB catalogue can override the job posting price', async () => {
    const product = await PaywallProduct.create({
      code: 'JOB_POSTING',
      name: 'Job posting fee (override)',
      price_paise: 4900,
    });
    created.products.push(product);

    const res = await createJob();
    expect(res.statusCode).toBe(201);
    expect(res.body.data.payment.amount_paise).toBe(4900);

    await PaywallProduct.deleteOne({ _id: product._id });
    created.products = created.products.filter((p) => String(p._id) !== String(product._id));
  });
});
