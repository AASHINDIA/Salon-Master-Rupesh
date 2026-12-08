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
  JobPostingPayment,
  PaywallProduct,
} from '../src/models/index.js';
import { config } from '../src/Config/index.js';
import {
  createJobPosting,
  payJobPostingWithWallet,
  payJobPostingWithFreePost,
  getJobPostingQuota,
} from '../src/Controller/JOB/jobPostingController.js';
import {
  getSalonQuota,
  setFreeLimit,
  resetFreeUsed,
  quotaSnapshot,
  startOfMonthUTC,
} from '../src/services/jobPostingQuota.service.js';
import { importJobPostings } from '../src/services/jobPostingImport.service.js';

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

describe('job posting free quota', () => {
  const created = {
    users: [],
    wallets: [],
    salons: [],
    skills: [],
    jobs: [],
  };

  let user;
  let salon;
  let skill;
  let wallet;

  const newJobBody = () => ({
    job_title: 'Hair Stylist',
    job_description: 'Experienced professional needed for a busy salon.',
    required_experience: '1 year',
    salary_type: 'Fixed',
    salary_range: { min: 15000, max: 25000 },
    job_type: 'Full-time',
    skills: [skill._id],
  });

  const createJob = async () => {
    const req = makeReq({ user, body: newJobBody() });
    const res = makeRes();
    await createJobPosting(req, res);
    if (res.statusCode === 201) created.jobs.push(res.body.data);
    return res;
  };

  const payFree = async (jobId) => {
    const res = makeRes();
    await payJobPostingWithFreePost(makeReq({ user, params: { id: String(jobId) } }), res);
    return res;
  };

  const setQuota = (freeLimit, used = 0) =>
    Salon.updateOne(
      { _id: salon._id },
      {
        $set: {
          'job_posting_quota.free_limit': freeLimit,
          'job_posting_quota.free_used': used,
          'job_posting_quota.period_start': startOfMonthUTC(),
          'job_posting_quota.updated_at': new Date(),
        },
      }
    );

  beforeAll(async () => {
    user = await MainUser.create({
      name: `Quota Owner ${uuidv4().slice(0, 8)}`,
      email: `${uuidv4()}@example.com`,
      whatsapp_number: `+9197${Math.floor(10000000 + Math.random() * 89999999)}`,
      domain_type: 'salon',
      imported: true,
    });
    created.users.push(user);

    salon = await Salon.create({
      user_id: user._id,
      salon_name: 'Quota Test Salon',
      is_claimed: true,
      address: { country: 'India', state: 'Maharashtra', city: 'Pune' },
    });
    created.salons.push(salon);

    skill = await Skill.create({ skill_name: `Haircut ${uuidv4().slice(0, 6)}` });
    created.skills.push(skill);

    wallet = await Wallet.create({
      userId: user._id,
      balance: config.paywall.jobPostingRupees * 100 + 5000,
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });
    created.wallets.push(wallet);
  });

  afterAll(async () => {
    const jobIds = created.jobs.map((j) => j._id);
    const userIds = created.users.map((u) => u._id);
    const walletIds = created.wallets.map((w) => w._id);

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
    await PaywallProduct.deleteMany({ code: 'JOB_POSTING_QUOTA_TEST' });
  });

  test('defaults to zero free posts (always paid)', async () => {
    await setQuota(0);

    const res = await createJob('Default Paid Stylist');
    expect(res.statusCode).toBe(201);
    expect(res.body.quota.free_limit).toBe(0);
    expect(res.body.quota.free_remaining).toBe(0);
    expect(res.body.payment.options.use_free).toBe(false);
    expect(res.body.data.payment_status).toBe('PENDING');
    expect(res.body.data.is_active).toBe(false);
  });

  test('GET quota reports the allowance and the price', async () => {
    await setQuota(2);

    const res = makeRes();
    await getJobPostingQuota(makeReq({ user }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.free_limit).toBe(2);
    expect(res.body.data.free_remaining).toBe(2);
    expect(res.body.data.next_post_is_free).toBe(true);
    expect(res.body.data.price_paise).toBe(config.paywall.jobPostingRupees * 100);
  });

  test('the salon chooses a free post and the job is published', async () => {
    await setQuota(2);

    const created0 = await createJob('Free Post Stylist');
    expect(created0.body.payment.options.use_free).toBe(true);

    const res = await payFree(created0.body.data._id);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.payment_status).toBe('PAID');
    expect(res.body.data.is_active).toBe(true);
    expect(res.body.data.payment.method).toBe('FREE');
    expect(res.body.quota.free_used).toBe(1);
    expect(res.body.quota.free_remaining).toBe(1);

    const record = await JobPostingPayment.findOne({
      job_id: created0.body.data._id,
      status: 'PAID',
    }).lean();
    expect(record.method).toBe('FREE');
    expect(record.amount_paise).toBe(0);

    const entitlement = await Entitlement.findOne({
      owner_id: user._id,
      resource_type: 'JOB_POSTING',
      resource_id: String(created0.body.data._id),
    }).lean();
    expect(entitlement).toBeTruthy();
    expect(entitlement.granted_via).toBe('FREE');
  });

  test('a free-post retry does not consume a second post', async () => {
    await setQuota(2);

    const job = await createJob('Retry Free Stylist');
    const first = await payFree(job.body.data._id);
    expect(first.statusCode).toBe(200);
    expect(first.body.quota.free_used).toBe(1);

    const second = await payFree(job.body.data._id);
    expect(second.statusCode).toBe(200);
    expect(second.body.alreadyPaid).toBe(true);
    expect(second.body.quota.free_used).toBe(1);
  });

  test('exhausted quota returns FREE_QUOTA_EXHAUSTED and the job stays hidden', async () => {
    await setQuota(1);

    const job = await createJob('No Quota Stylist');
    const first = await payFree(job.body.data._id);
    expect(first.statusCode).toBe(200);

    const extra = await createJob('Second No Quota Stylist');
    const rejected = await payFree(extra.body.data._id);

    expect(rejected.statusCode).toBe(409);
    expect(rejected.body.code).toBe('FREE_QUOTA_EXHAUSTED');

    const stored = await JobPosting.findById(extra.body.data._id).lean();
    expect(stored.payment_status).toBe('PENDING');
    expect(stored.is_active).toBe(false);
    expect(await getSalonQuota(salon._id)).toMatchObject({ free_used: 1, free_remaining: 0 });
  });

  test('wallet payment still works when a free post is available', async () => {
    await setQuota(3);
    const before = await Wallet.findById(wallet._id).lean();

    const job = await createJob('Wallet Over Free Stylist');
    const res = makeRes();
    await payJobPostingWithWallet(
      makeReq({ user, params: { id: String(job.body.data._id) } }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data.payment_status).toBe('PAID');
    expect(res.body.data.payment.method).toBe('WALLET');

    // Paying with the wallet must not consume a free post.
    const quota = await getSalonQuota(salon._id);
    expect(quota.free_used).toBe(0);

    const after = await Wallet.findById(wallet._id).lean();
    expect(after.balance).toBe(before.balance - config.paywall.jobPostingRupees * 100);
  });

  test('the counter resets lazily on a new month', async () => {
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1));
    await Salon.updateOne(
      { _id: salon._id },
      {
        $set: {
          'job_posting_quota.free_limit': 2,
          'job_posting_quota.free_used': 2,
          'job_posting_quota.period_start': lastMonth,
        },
      }
    );

    const quota = await getSalonQuota(salon._id);
    expect(quota.free_used).toBe(0);
    expect(quota.free_remaining).toBe(2);
    expect(new Date(quota.period_start).getTime()).toBe(startOfMonthUTC().getTime());
  });

  test('admin can set the limit and reset usage', async () => {
    const set = await setFreeLimit(salon._id, 4);
    expect(set.free_limit).toBe(4);

    // Consume one, then reset through the admin helper.
    const job = await createJob('Admin Reset Stylist');
    await payFree(job.body.data._id);
    expect((await getSalonQuota(salon._id)).free_used).toBe(1);

    const reset = await resetFreeUsed(salon._id);
    expect(reset.free_used).toBe(0);
    expect(reset.free_remaining).toBe(4);

    await expect(setFreeLimit(salon._id, -1)).rejects.toMatchObject({ code: 400 });
  });

  test('quotaSnapshot treats a stale period as unused', () => {
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1));
    const snapshot = quotaSnapshot({
      free_limit: 2,
      free_used: 2,
      period_start: lastMonth,
    });
    expect(snapshot.free_used).toBe(0);
    expect(snapshot.free_remaining).toBe(2);
  });

  test('owner bulk upload consumes quota then keeps the rest unpaid', async () => {
    await setQuota(1, 0);

    const rows = [
      { job_title: 'Hair Stylist', job_description: 'Bulk row one', vacancy_count: 1 },
      { job_title: 'Beautician', job_description: 'Bulk row two', vacancy_count: 1 },
    ];

    const summary = await importJobPostings(rows, {
      forcedSalon: salon,
      source: 'owner-csv',
      quotaMode: 'consume',
    });

    expect(summary.jobsCreated).toBe(2);
    expect(summary.freePostsUsed).toBe(1);
    expect(summary.pendingPayment).toBe(1);
    expect(summary.pendingJobIds).toHaveLength(1);

    const paid = await JobPosting.findOne({
      salon_id: salon._id,
      payment_status: 'PAID',
      'payment.method': 'FREE',
      job_description: 'Bulk row one',
    }).lean();
    expect(paid).toBeTruthy();

    const draft = await JobPosting.findOne({
      salon_id: salon._id,
      payment_status: 'PENDING',
      job_description: 'Bulk row two',
    }).lean();
    expect(draft).toBeTruthy();
    expect(draft.is_active).toBe(false);
    expect(draft.payment.amount_paise).toBe(config.paywall.jobPostingRupees * 100);

    created.jobs.push({ _id: paid._id }, { _id: draft._id });
  });
});
