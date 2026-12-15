import request from 'supertest';
import mongoose from 'mongoose';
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
  name: `Cart ${label}`,
  email: `cart-${label}-${uuidv4()}@example.com`,
  whatsapp_number: `+9198777${Math.floor(10000 + Math.random() * 89999)}`,
  whatsappOptIn: true,
  domain_type,
  imported: true,
});

const makeWallet = (user, balance) => Wallet.create({
  userId: user._id, balance, heldBalance: 0, currency: 'INR', status: 'ACTIVE',
});

describe('Training cart purchase (several courses and lectures)', () => {
  let rich;
  let richToken;
  let richWallet;
  let owner;
  let ownerToken;
  let ownerWallet;
  let mismatch;
  let mismatchToken;
  let mismatchWallet;
  let poor;
  let poorToken;
  let poorWallet;
  let badCart;
  let badCartToken;
  let badCartWallet;
  let refunder;
  let refunderToken;
  let refunderWallet;
  let arrays;
  let arraysToken;
  let arraysWallet;
  let admin;
  let adminToken;

  let courseA;
  let courseB;
  let courseFree;
  let lessonA1;
  let lessonA2;
  let lessonA3;
  let lessonB1;
  let lessonB2;

  const users = () => [
    rich, owner, mismatch, poor, badCart, refunder, arrays, admin,
  ].filter(Boolean);

  const quote = (token, body) => request(app)
    .post('/api/v1/training/purchase/quote')
    .set({ Authorization: `Bearer ${token}` })
    .send(body);

  const buyCart = (token, body) => request(app)
    .post('/api/v1/training/purchase/wallet')
    .set({ Authorization: `Bearer ${token}` })
    .send(body);

  const walletOf = async (wallet) => (await Wallet.findById(wallet._id).lean()).balance;
  const transactionCount = async (wallet) =>
    Transaction.countDocuments({ walletId: wallet._id });

  beforeAll(async () => {
    const { default: appModule } = await import('../src/app.js');
    app = appModule;

    rich = await makeUser('rich');
    richToken = sign(rich, 'worker');
    richWallet = await makeWallet(rich, 100000);

    owner = await makeUser('owner');
    ownerToken = sign(owner, 'worker');
    ownerWallet = await makeWallet(owner, 100000);

    mismatch = await makeUser('mismatch');
    mismatchToken = sign(mismatch, 'worker');
    mismatchWallet = await makeWallet(mismatch, 100000);

    poor = await makeUser('poor');
    poorToken = sign(poor, 'worker');
    poorWallet = await makeWallet(poor, 10000);

    badCart = await makeUser('bad');
    badCartToken = sign(badCart, 'worker');
    badCartWallet = await makeWallet(badCart, 100000);

    refunder = await makeUser('refunder');
    refunderToken = sign(refunder, 'worker');
    refunderWallet = await makeWallet(refunder, 100000);

    arrays = await makeUser('arrays');
    arraysToken = sign(arrays, 'worker');
    arraysWallet = await makeWallet(arrays, 100000);

    admin = await makeUser('admin', 'superadmin');
    adminToken = sign(admin, 'superadmin');

    const base = {
      status: 'published',
      publishAt: new Date(Date.now() - 60_000),
    };
    courseA = await Course.create({
      ...base,
      category: 'masterclass',
      format: 'series',
      title: `Cart course A ${uuidv4()}`,
      description: 'Mixed cart course A',
      price: 499,
    });
    courseB = await Course.create({
      ...base,
      category: 'masterclass',
      format: 'series',
      title: `Cart course B ${uuidv4()}`,
      description: 'Mixed cart course B',
      price: 199,
    });
    courseFree = await Course.create({
      ...base,
      category: 'free',
      format: 'series',
      title: `Cart free course ${uuidv4()}`,
      description: 'Nothing to buy here',
      price: 0,
    });

    const lessonBase = { ...base, isFree: false, meetLink: 'https://example.com/live' };
    lessonA1 = await Lesson.create({ ...lessonBase, course: courseA._id, title: 'Cart A1', price: 99 });
    lessonA2 = await Lesson.create({ ...lessonBase, course: courseA._id, title: 'Cart A2', price: 149 });
    lessonA3 = await Lesson.create({ ...lessonBase, course: courseA._id, title: 'Cart A3 (course only)', price: 0 });
    lessonB1 = await Lesson.create({ ...lessonBase, course: courseB._id, title: 'Cart B1', price: 79 });
    lessonB2 = await Lesson.create({
      ...lessonBase, course: courseB._id, title: 'Cart B2 (free)', price: 59, isFree: true,
    });
  }, 60000);

  afterAll(async () => {
    const ids = users().map((user) => user._id);
    if (ids.length) {
      const walletIds = (await Wallet.find({ userId: { $in: ids } }).lean()).map((w) => w._id);
      await Transaction.deleteMany({ walletId: { $in: walletIds } });
      await LedgerEntry.deleteMany({ walletId: { $in: walletIds } });
      await Wallet.deleteMany({ userId: { $in: ids } });
      await Purchase.deleteMany({ user: { $in: ids } });
      await TrainingLedgerEntry.deleteMany({ user: { $in: ids } });
    }
    const courseIds = [courseA?._id, courseB?._id, courseFree?._id].filter(Boolean);
    if (courseIds.length) {
      await Lesson.deleteMany({ course: { $in: courseIds } });
      await Course.deleteMany({ _id: { $in: courseIds } });
    }
    await MainUser.deleteMany({ _id: { $in: ids } });
  }, 60000);

  test('quote prices a mixed cart and never moves money', async () => {
    const res = await quote(richToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonA1._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
    }).expect(200);

    expect(res.body.totalPaise).toBe(57800); // 499 + 79, A1 is covered by course A
    expect(res.body.canPay).toBe(true);
    expect(res.body.wallet.balance).toBe(100000);

    const byId = new Map(res.body.items.map((item) => [item.id, item]));
    expect(byId.get(String(courseA._id)).payable).toBe(true);
    expect(byId.get(String(lessonA1._id)).payable).toBe(false);
    expect(byId.get(String(lessonA1._id)).reason).toBe('COVERED_BY_COURSE');
    expect(byId.get(String(lessonB1._id)).payable).toBe(true);
    expect(byId.get(String(lessonB1._id)).pricePaise).toBe(7900);

    expect(await Purchase.countDocuments({ user: rich._id })).toBe(0);
    expect(await walletOf(richWallet)).toBe(100000);
  }, 30000);

  test('one wallet debit buys the whole mixed cart', async () => {
    const res = await buyCart(richToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonA1._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
      expectedAmountPaise: 57800,
    }).expect(200);

    expect(res.body.totalPaise).toBe(57800);
    expect(res.body.purchases).toHaveLength(2);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0].reason).toBe('COVERED_BY_COURSE');
    expect(await walletOf(richWallet)).toBe(42200);

    // One debit for the cart total.
    const debits = await Transaction.find({
      walletId: richWallet._id, type: 'DEBIT',
    }).lean();
    expect(debits).toHaveLength(1);
    expect(debits[0].referenceType).toBe('TRAINING_CART');
    expect(debits[0].amount).toBe(57800);
    expect(debits[0].meta.items).toHaveLength(2);

    // A normal purchase row per target, both pointing at the same wallet txn.
    const purchases = await Purchase.find({ user: rich._id }).lean();
    const courseRow = purchases.find((p) => !p.lesson);
    const lessonRow = purchases.find((p) => p.lesson);
    expect(String(courseRow.course)).toBe(String(courseA._id));
    expect(courseRow.amount).toBe(499);
    expect(courseRow.scope).toBe('course');
    expect(String(lessonRow.course)).toBe(String(courseB._id));
    expect(String(lessonRow.lesson)).toBe(String(lessonB1._id));
    expect(lessonRow.amount).toBe(79);

    const ledger = await TrainingLedgerEntry.find({
      user: rich._id, entryType: 'PURCHASE',
    }).lean();
    expect(ledger).toHaveLength(2);
    expect(new Set(ledger.map((row) => row.paymentId)).size).toBe(1);
    expect((await Course.findById(courseA._id).lean()).purchasesCount).toBe(1);
    expect((await Lesson.findById(lessonB1._id).lean()).purchasesCount).toBe(1);
  }, 30000);

  test('duplicate cart items are charged once', async () => {
    const res = await buyCart(ownerToken, {
      items: [
        { type: 'lesson', id: String(lessonA2._id) },
        { type: 'lesson', id: String(lessonA2._id) },
      ],
    }).expect(200);

    expect(res.body.totalPaise).toBe(14900);
    expect(res.body.purchases).toHaveLength(1);
    expect(await walletOf(ownerWallet)).toBe(85100);
  }, 30000);

  test('the separate courseIds / lessonIds shape works too', async () => {
    const res = await buyCart(arraysToken, {
      courseIds: [String(courseB._id)],
      lessonIds: [String(lessonA1._id)],
    }).expect(200);

    expect(res.body.totalPaise).toBe(29800); // 199 + 99
    expect(res.body.purchases).toHaveLength(2);
    expect(await walletOf(arraysWallet)).toBe(70200);
  }, 30000);

  test('an already owned course is skipped and only the lecture is charged', async () => {
    const first = await request(app)
      .post(`/api/v1/training/courses/${courseA._id}/purchase/wallet`)
      .set({ Authorization: `Bearer ${ownerToken}` })
      .send({})
      .expect(200);
    expect(first.body.purchase.scope).toBe('course');

    const before = await walletOf(ownerWallet);
    const res = await buyCart(ownerToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
    }).expect(200);

    expect(res.body.totalPaise).toBe(7900);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0].reason).toBe('ALREADY_OWNED');
    expect(res.body.purchases).toHaveLength(1);
    expect(await walletOf(ownerWallet)).toBe(before - 7900);
  }, 30000);

  test('a cart of owned items charges nothing', async () => {
    const before = await walletOf(ownerWallet);
    const txns = await Transaction.countDocuments({ walletId: ownerWallet._id });

    const res = await buyCart(ownerToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
    }).expect(200);

    expect(res.body.alreadyPurchased).toBe(true);
    expect(res.body.totalPaise).toBe(0);
    expect(res.body.purchases).toHaveLength(2);
    expect(await walletOf(ownerWallet)).toBe(before);
    expect(await Transaction.countDocuments({ walletId: ownerWallet._id })).toBe(txns);
  }, 30000);

  test('a price change returns 409 and charges nothing', async () => {
    const res = await buyCart(mismatchToken, {
      items: [{ type: 'course', id: String(courseB._id) }],
      expectedAmountPaise: 100,
    }).expect(409);

    expect(res.body.code).toBe('PRICE_CHANGED');
    expect(res.body.details.totalPaise).toBe(19900);
    expect(await Purchase.countDocuments({ user: mismatch._id })).toBe(0);
    expect(await walletOf(mismatchWallet)).toBe(100000);
  }, 30000);

  test('an empty wallet rejects the whole cart and grants nothing', async () => {
    const res = await buyCart(poorToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
    }).expect(402);

    expect(res.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(res.body.required).toBe(57800);
    expect(res.body.available).toBe(10000);
    expect(await Purchase.countDocuments({ user: poor._id })).toBe(0);
    expect(await transactionCount(poorWallet)).toBe(0);
  }, 30000);

  test('a free course rejects the whole cart', async () => {
    const res = await buyCart(badCartToken, {
      items: [
        { type: 'course', id: String(courseB._id) },
        { type: 'course', id: String(courseFree._id) },
      ],
    }).expect(400);

    expect(res.body.code).toBe('CART_ITEMS_INVALID');
    expect(res.body.details).toEqual([
      expect.objectContaining({ type: 'course', reason: 'FREE_COURSE' }),
    ]);
    expect(await Purchase.countDocuments({ user: badCart._id })).toBe(0);
    expect(await walletOf(badCartWallet)).toBe(100000);
  }, 30000);

  test('a lecture that is only part of the course rejects the cart', async () => {
    const res = await buyCart(badCartToken, {
      items: [
        { type: 'course', id: String(courseB._id) },
        { type: 'lesson', id: String(lessonA3._id) },
      ],
    }).expect(400);

    expect(res.body.code).toBe('CART_ITEMS_INVALID');
    expect(res.body.details).toEqual([
      expect.objectContaining({ type: 'lesson', reason: 'NOT_SOLD_SEPARATELY' }),
    ]);
    expect(await walletOf(badCartWallet)).toBe(100000);
  }, 30000);

  test('a free lecture rejects the cart', async () => {
    const res = await buyCart(badCartToken, {
      items: [{ type: 'lesson', id: String(lessonB2._id) }],
    }).expect(400);

    expect(res.body.code).toBe('CART_ITEMS_INVALID');
    expect(res.body.details[0].reason).toBe('FREE_LESSON');
  }, 30000);

  test('retrying the same cart does not charge twice', async () => {
    const before = await walletOf(richWallet);
    const res = await buyCart(richToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonA1._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
    }).expect(200);

    expect(res.body.alreadyPurchased).toBe(true);
    expect(await walletOf(richWallet)).toBe(before);
    expect(await Transaction.countDocuments({ walletId: richWallet._id, type: 'DEBIT' })).toBe(1);
  }, 30000);

  test('refunding one cart item returns only that item amount', async () => {
    await buyCart(refunderToken, {
      items: [
        { type: 'course', id: String(courseA._id) },
        { type: 'lesson', id: String(lessonB1._id) },
      ],
    }).expect(200);
    expect(await walletOf(refunderWallet)).toBe(42200);

    const courseRow = await Purchase.findOne({ user: refunder._id, lesson: null });
    expect(courseRow).toBeTruthy();

    await request(app)
      .put(`/api/v1/training/admin/purchases/${courseRow._id}/refund`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    expect(await walletOf(refunderWallet)).toBe(92100); // 42200 + 49900
    const lessonRow = await Purchase.findOne({
      user: refunder._id, lesson: lessonB1._id,
    }).lean();
    expect(lessonRow.status).toBe('paid');
  }, 40000);

  test('an oversized or malformed cart is rejected', async () => {
    const tooMany = await buyCart(richToken, {
      courseIds: Array.from({ length: 21 }, () => new mongoose.Types.ObjectId().toString()),
    }).expect(400);
    expect(tooMany.body.code).toBe('CART_TOO_LARGE');

    const invalid = await buyCart(richToken, {
      items: [{ type: 'course', id: 'not-an-id' }],
    }).expect(400);
    expect(invalid.body.code).toBe('INVALID_CART_ITEM');

    const empty = await buyCart(richToken, { items: [] }).expect(400);
    expect(empty.body.code).toBe('EMPTY_CART');
  }, 30000);
});
