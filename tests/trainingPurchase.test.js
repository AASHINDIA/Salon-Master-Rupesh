import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import {
  Wallet,
  Transaction,
  LedgerEntry,
  TrainingLedgerEntry,
} from '../src/models/index.js';
import MainUser from '../src/Modal/Users/User.js';
import Course from '../src/Modal/Training/Course.js';
import Lesson from '../src/Modal/Training/Lesson.js';
import { Purchase } from '../src/Modal/Training/Engagement.js';
import { config } from '../src/Config/index.js';

let app;

const sign = (user, role) =>
  jwt.sign({ id: user._id.toString(), email: user.email, role }, config.jwt.secret, {
    expiresIn: '1h',
  });

const makeUser = (label, domain_type = 'worker') => MainUser.create({
  name: `Training ${label}`,
  email: `training-${label}-${uuidv4()}@example.com`,
  whatsapp_number: `+9198765${Math.floor(10000 + Math.random() * 89999)}`,
  whatsappOptIn: true,
  domain_type,
  imported: true,
});

const makeCourse = (overrides = {}) => Course.create({
  category: 'masterclass',
  format: 'series',
  title: `Paid course ${uuidv4()}`,
  description: 'Purchase flow test',
  price: 499,
  status: 'published',
  publishAt: new Date(Date.now() - 60_000),
  ...overrides,
});

describe('Training course purchase', () => {
  let buyer;
  let buyerToken;
  let buyerWallet;
  let admin;
  let adminToken;
  let course;
  let lesson;

  const buy = (token, courseId, body = {}) => request(app)
    .post(`/api/v1/training/courses/${courseId}/purchase/wallet`)
    .set({ Authorization: `Bearer ${token}` })
    .send(body);

  beforeAll(async () => {
    const { default: appModule } = await import('../src/app.js');
    app = appModule;

    buyer = await makeUser('buyer');
    buyerToken = sign(buyer, 'worker');
    buyerWallet = await Wallet.create({
      userId: buyer._id,
      balance: 100000, // ₹1,000
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });

    admin = await makeUser('admin', 'superadmin');
    adminToken = sign(admin, 'superadmin');

    course = await makeCourse();
    lesson = await Lesson.create({
      course: course._id,
      title: 'First paid lecture',
      meetLink: 'https://example.com/live',
      isFree: false,
      status: 'published',
      publishAt: new Date(Date.now() - 60_000),
    });
  }, 60000);

  afterAll(async () => {
    if (buyer?._id) {
      const wallet = await Wallet.findOne({ userId: buyer._id }).lean();
      if (wallet) {
        await Transaction.deleteMany({ walletId: wallet._id });
        await LedgerEntry.deleteMany({ walletId: wallet._id });
        await Wallet.deleteOne({ _id: wallet._id });
      }
    }
    if (buyer?._id || admin?._id) {
      await Purchase.deleteMany({ user: { $in: [buyer?._id, admin?._id].filter(Boolean) } });
      await TrainingLedgerEntry.deleteMany({ user: { $in: [buyer?._id, admin?._id].filter(Boolean) } });
    }
    if (course?._id) {
      await Lesson.deleteMany({ course: course._id });
      await Course.deleteOne({ _id: course._id });
    }
    if (buyer?._id || admin?._id) {
      await MainUser.deleteMany({ _id: { $in: [buyer?._id, admin?._id].filter(Boolean) } });
    }
  }, 60000);

  test('a paid lecture is locked before buying', async () => {
    const play = await request(app)
      .get(`/api/v1/training/lessons/${lesson._id}/play`)
      .set({ Authorization: `Bearer ${buyerToken}` })
      .expect(402);

    expect(play.body.code).toBe('PAYMENT_REQUIRED');
  }, 20000);

  test('buys with wallet money in one atomic step', async () => {
    const res = await buy(buyerToken, course._id, { expectedAmountPaise: 49900 }).expect(200);

    expect(res.body.alreadyPurchased).toBe(false);
    expect(res.body.purchase.status).toBe('paid');
    expect(res.body.purchase.amount).toBe(499);
    expect(res.body.wallet.balance).toBe(50100);

    const wallet = await Wallet.findById(buyerWallet._id).lean();
    expect(wallet.balance).toBe(50100);

    const purchases = await Purchase.find({ user: buyer._id, course: course._id }).lean();
    expect(purchases).toHaveLength(1);

    const txns = await Transaction.find({ walletId: buyerWallet._id }).lean();
    expect(txns).toHaveLength(1);
    expect(txns[0].status).toBe('SUCCESS');
    expect(txns[0].referenceType).toBe('TRAINING_COURSE');

    const ledger = await LedgerEntry.find({ walletId: buyerWallet._id }).lean();
    expect(ledger).toHaveLength(1);
    expect(ledger[0].balanceAfter).toBe(50100);

    const business = await TrainingLedgerEntry.find({ purchase: purchases[0]._id }).lean();
    expect(business).toHaveLength(1);
    expect(business[0].entryType).toBe('PURCHASE');
    expect(business[0].source).toBe('WALLET');

    const freshCourse = await Course.findById(course._id).lean();
    expect(freshCourse.purchasesCount).toBe(1);
  }, 30000);

  test('a second buy does not charge again', async () => {
    const res = await buy(buyerToken, course._id).expect(200);

    expect(res.body.alreadyPurchased).toBe(true);

    const wallet = await Wallet.findById(buyerWallet._id).lean();
    expect(wallet.balance).toBe(50100);
    expect(await Transaction.countDocuments({ walletId: buyerWallet._id })).toBe(1);
    expect(await Purchase.countDocuments({ user: buyer._id, course: course._id })).toBe(1);
  }, 30000);

  test('the paid lecture plays after purchase', async () => {
    await request(app)
      .get(`/api/v1/training/lessons/${lesson._id}/play`)
      .set({ Authorization: `Bearer ${buyerToken}` })
      .expect(200);
  }, 20000);

  test('a different user with no money cannot buy', async () => {
    const poor = await makeUser('poor');
    await Wallet.create({
      userId: poor._id,
      balance: 100,
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });
    const poorToken = sign(poor, 'worker');

    const res = await buy(poorToken, course._id).expect(402);
    expect(res.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(res.body.required).toBe(49900);
    expect(res.body.available).toBe(100);

    expect(await Purchase.countDocuments({ user: poor._id, course: course._id })).toBe(0);
    expect(await Transaction.countDocuments({ walletId: (await Wallet.findOne({ userId: poor._id }))._id })).toBe(0);

    await Wallet.deleteOne({ userId: poor._id });
    await MainUser.deleteOne({ _id: poor._id });
  }, 30000);

  test('a free course never touches the wallet', async () => {
    const free = await makeCourse({ category: 'free', price: 0, provider: null });

    const res = await buy(buyerToken, free._id).expect(400);
    expect(res.body.code).toBe('FREE_COURSE');

    const wallet = await Wallet.findById(buyerWallet._id).lean();
    expect(wallet.balance).toBe(50100);

    await Course.deleteOne({ _id: free._id });
  }, 20000);

  test('admin refund returns wallet money once and blocks the lecture again', async () => {
    const purchase = await Purchase.findOne({ user: buyer._id, course: course._id });

    const res = await request(app)
      .put(`/api/v1/training/admin/purchases/${purchase._id}/refund`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    expect(res.body.status).toBe('refunded');

    const wallet = await Wallet.findById(buyerWallet._id).lean();
    expect(wallet.balance).toBe(100000);

    const refunds = await Transaction.find({ walletId: buyerWallet._id, type: 'REFUND' }).lean();
    expect(refunds).toHaveLength(1);
    expect(refunds[0].idempotencyKey).toContain('training-refund');

    const refundRows = await TrainingLedgerEntry.find({ purchase: purchase._id, entryType: 'REFUND' }).lean();
    expect(refundRows).toHaveLength(1);

    // Refund twice: no second credit, no second transaction.
    await request(app)
      .put(`/api/v1/training/admin/purchases/${purchase._id}/refund`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    const after = await Wallet.findById(buyerWallet._id).lean();
    expect(after.balance).toBe(100000);
    expect(await Transaction.countDocuments({ walletId: buyerWallet._id })).toBe(2);

    // Access is gone again.
    await request(app)
      .get(`/api/v1/training/lessons/${lesson._id}/play`)
      .set({ Authorization: `Bearer ${buyerToken}` })
      .expect(402);
  }, 40000);

  test('a course priced 0 makes every lecture free automatically', async () => {
    const freePriced = await makeCourse({ price: 0 });
    const freeLesson = await Lesson.create({
      course: freePriced._id,
      title: 'Not marked free, but the course is free',
      meetLink: 'https://example.com/live',
      isFree: false,
      status: 'published',
      publishAt: new Date(Date.now() - 60_000),
    });

    try {
      // The consumer sees no lock even though the lecture is not a preview.
      const detail = await request(app)
        .get(`/api/v1/training/courses/${freePriced._id}`)
        .expect(200);
      expect(detail.body.lessons.find((l) => l._id === String(freeLesson._id)).locked).toBe(false);

      // Playback works without login or purchase.
      await request(app)
        .get(`/api/v1/training/lessons/${freeLesson._id}/play`)
        .expect(200);

      // There is nothing to buy.
      const balanceBefore = (await Wallet.findById(buyerWallet._id).lean()).balance;
      const res = await buy(buyerToken, freePriced._id).expect(400);
      expect(res.body.code).toBe('FREE_COURSE');

      const wallet = await Wallet.findById(buyerWallet._id).lean();
      expect(wallet.balance).toBe(balanceBefore);
    } finally {
      await Lesson.deleteMany({ course: freePriced._id });
      await Course.deleteOne({ _id: freePriced._id });
    }
  }, 30000);

  test('lowering the price to 0 unlocks paid lectures and raising it locks them again', async () => {
    // The paid course still has a non-free lecture from the start of this suite.
    await request(app)
      .put(`/api/v1/training/courses/${course._id}`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .send({ price: 0 })
      .expect(200);

    await request(app)
      .get(`/api/v1/training/lessons/${lesson._id}/play`)
      .expect(200);

    await request(app)
      .put(`/api/v1/training/courses/${course._id}`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .send({ price: 499 })
      .expect(200);

    // Paid again: an anonymous visitor must log in and buy.
    await request(app)
      .get(`/api/v1/training/lessons/${lesson._id}/play`)
      .expect(401);
  }, 30000);

  test('re-buying after a refund charges once with a new ledger row', async () => {
    const res = await buy(buyerToken, course._id).expect(200);

    expect(res.body.purchase.status).toBe('paid');

    const wallet = await Wallet.findById(buyerWallet._id).lean();
    expect(wallet.balance).toBe(50100);

    const rows = await TrainingLedgerEntry.find({ user: buyer._id, course: course._id, entryType: 'PURCHASE' }).lean();
    expect(rows).toHaveLength(2);

    expect(await Course.findById(course._id).lean().then((c) => c.purchasesCount)).toBe(1);
  }, 30000);
});
