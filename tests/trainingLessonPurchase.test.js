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

// Bunny embed URLs need a library id. Tests never call Bunny itself.
const OLD_LIBRARY = process.env.BUNNY_LIBRARY_ID;
process.env.BUNNY_LIBRARY_ID = '123456';

const FULL_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const PREVIEW_A = 'bbbbbbbb-2222-4222-8222-222222222222';
const FULL_B = 'cccccccc-3333-4333-8333-333333333333';
const FULL_C = 'dddddddd-4444-4444-8444-444444444444';
const FULL_FREE = 'eeeeeeee-5555-4555-8555-555555555555';

const sign = (user, role) =>
  jwt.sign({ id: user._id.toString(), email: user.email, role }, config.jwt.secret, {
    expiresIn: '1h',
  });

const makeUser = (label, domain_type = 'worker') => MainUser.create({
  name: `Lecture ${label}`,
  email: `lecture-${label}-${uuidv4()}@example.com`,
  whatsapp_number: `+9198766${Math.floor(10000 + Math.random() * 89999)}`,
  whatsappOptIn: true,
  domain_type,
  imported: true,
});

describe('Single lecture purchases and free previews', () => {
  let buyer;
  let buyerToken;
  let buyerWallet;
  let buyer2;
  let buyer2Token;
  let buyer2Wallet;
  let poor;
  let poorToken;
  let admin;
  let adminToken;
  let course;
  let lessonA;
  let lessonB;
  let lessonC;
  let freeLesson;

  const buyLecture = (token, lessonId, body = {}) => request(app)
    .post(`/api/v1/training/lessons/${lessonId}/purchase/wallet`)
    .set({ Authorization: `Bearer ${token}` })
    .send(body);

  const buyCourse = (token, body = {}) => request(app)
    .post(`/api/v1/training/courses/${course._id}/purchase/wallet`)
    .set({ Authorization: `Bearer ${token}` })
    .send(body);

  const play = (token, lessonId) => request(app)
    .get(`/api/v1/training/lessons/${lessonId}/play`)
    .set(token ? { Authorization: `Bearer ${token}` } : {});

  const walletOf = async (id) => (await Wallet.findById(id).lean()).balance;

  beforeAll(async () => {
    const { default: appModule } = await import('../src/app.js');
    app = appModule;

    buyer = await makeUser('buyer');
    buyerToken = sign(buyer, 'worker');
    buyerWallet = await Wallet.create({
      userId: buyer._id, balance: 100000, heldBalance: 0, currency: 'INR', status: 'ACTIVE',
    });

    buyer2 = await makeUser('buyer2');
    buyer2Token = sign(buyer2, 'worker');
    buyer2Wallet = await Wallet.create({
      userId: buyer2._id, balance: 50000, heldBalance: 0, currency: 'INR', status: 'ACTIVE',
    });

    poor = await makeUser('poor');
    poorToken = sign(poor, 'worker');
    await Wallet.create({
      userId: poor._id, balance: 10000, heldBalance: 0, currency: 'INR', status: 'ACTIVE',
    });

    admin = await makeUser('admin', 'superadmin');
    adminToken = sign(admin, 'superadmin');

    course = await Course.create({
      category: 'masterclass',
      format: 'series',
      title: `Lecture pricing ${uuidv4()}`,
      description: 'Lecture purchase flow',
      price: 499,
      status: 'published',
      publishAt: new Date(Date.now() - 60_000),
    });

    const base = {
      course: course._id,
      isFree: false,
      status: 'published',
      publishAt: new Date(Date.now() - 60_000),
    };
    lessonA = await Lesson.create({
      ...base,
      title: 'Lecture A',
      price: 99,
      video: { provider: 'bunny', videoId: FULL_A },
      preview: { provider: 'bunny', videoId: PREVIEW_A },
    });
    lessonB = await Lesson.create({
      ...base,
      title: 'Lecture B',
      price: 149,
      video: { provider: 'bunny', videoId: FULL_B },
    });
    lessonC = await Lesson.create({
      ...base,
      title: 'Lecture C (course only)',
      price: 0,
      video: { provider: 'bunny', videoId: FULL_C },
    });
    freeLesson = await Lesson.create({
      ...base,
      title: 'Free sample lecture',
      price: 199,
      isFree: true,
      video: { provider: 'bunny', videoId: FULL_FREE },
    });
  }, 60000);

  afterAll(async () => {
    const ids = [buyer?._id, buyer2?._id, poor?._id, admin?._id].filter(Boolean);
    if (ids.length) {
      const walletIds = (await Wallet.find({ userId: { $in: ids } }).lean()).map((w) => w._id);
      await Transaction.deleteMany({ walletId: { $in: walletIds } });
      await LedgerEntry.deleteMany({ walletId: { $in: walletIds } });
      await Wallet.deleteMany({ userId: { $in: ids } });
      await Purchase.deleteMany({ user: { $in: ids } });
      await TrainingLedgerEntry.deleteMany({ user: { $in: ids } });
    }
    if (course?._id) {
      await Lesson.deleteMany({ course: course._id });
      await Course.deleteOne({ _id: course._id });
    }
    await MainUser.deleteMany({ _id: { $in: ids } });
    if (OLD_LIBRARY === undefined) delete process.env.BUNNY_LIBRARY_ID;
    else process.env.BUNNY_LIBRARY_ID = OLD_LIBRARY;
  }, 60000);

  test('every paid lecture is locked before buying', async () => {
    for (const lecture of [lessonA, lessonB, lessonC]) {
      const res = await play(buyerToken, lecture._id).expect(402);
      expect(res.body.code).toBe('PAYMENT_REQUIRED');
    }
    // The free sample works without any purchase.
    await play(null, freeLesson._id).expect(200);
  }, 20000);

  test('the preview clip is public and never exposes the full video', async () => {
    const res = await request(app)
      .get(`/api/v1/training/lessons/${lessonA._id}/preview`)
      .expect(200);

    expect(res.body.player.provider).toBe('bunny');
    expect(res.body.player.embedUrl).toContain(PREVIEW_A);
    expect(res.body.player.embedUrl).not.toContain(FULL_A);
  }, 20000);

  test('a paid lecture without a preview clip has nothing to preview', async () => {
    const res = await request(app)
      .get(`/api/v1/training/lessons/${lessonB._id}/preview`)
      .expect(404);

    expect(res.body.code).toBe('NO_PREVIEW');
  }, 20000);

  test('a free lecture uses its own video as the preview', async () => {
    const res = await request(app)
      .get(`/api/v1/training/lessons/${freeLesson._id}/preview`)
      .expect(200);

    expect(res.body.player.embedUrl).toContain(FULL_FREE);
  }, 20000);

  test('insufficient funds leaves the lecture locked and the wallet untouched', async () => {
    const res = await buyLecture(poorToken, lessonB._id).expect(402);
    expect(res.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(res.body.required).toBe(14900);

    expect(await Purchase.countDocuments({ user: poor._id })).toBe(0);
    const wallet = await Wallet.findOne({ userId: poor._id }).lean();
    expect(wallet.balance).toBe(10000);
  }, 30000);

  test('buying one lecture unlocks only that lecture', async () => {
    const res = await buyLecture(buyer2Token, lessonB._id, { expectedAmountPaise: 14900 }).expect(200);

    expect(res.body.purchase.status).toBe('paid');
    expect(res.body.purchase.scope).toBe('lesson');
    expect(res.body.purchase.amount).toBe(149);
    expect(await walletOf(buyer2Wallet._id)).toBe(35100);

    await play(buyer2Token, lessonB._id).expect(200);
    await play(buyer2Token, lessonA._id).expect(402);
    await play(buyer2Token, lessonC._id).expect(402);

    const detail = await request(app)
      .get(`/api/v1/training/courses/${course._id}`)
      .set({ Authorization: `Bearer ${buyer2Token}` })
      .expect(200);
    const byId = new Map(detail.body.lessons.map((l) => [String(l._id), l]));
    expect(byId.get(String(lessonB._id)).locked).toBe(false);
    expect(byId.get(String(lessonB._id)).purchased).toBe(true);
    expect(byId.get(String(lessonA._id)).locked).toBe(true);
    expect(detail.body.purchased).toBe(false);
  }, 30000);

  test('a duplicate lecture purchase does not charge twice', async () => {
    const res = await buyLecture(buyer2Token, lessonB._id).expect(200);
    expect(res.body.alreadyPurchased).toBe(true);
    expect(await walletOf(buyer2Wallet._id)).toBe(35100);
  }, 30000);

  test('refunding a lecture revokes it and returns the wallet money once', async () => {
    const purchase = await Purchase.findOne({ user: buyer2._id, lesson: lessonB._id });
    expect(purchase).toBeTruthy();

    await request(app)
      .put(`/api/v1/training/admin/purchases/${purchase._id}/refund`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    expect(await walletOf(buyer2Wallet._id)).toBe(50000);
    await play(buyer2Token, lessonB._id).expect(402);

    await request(app)
      .put(`/api/v1/training/admin/purchases/${purchase._id}/refund`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    expect(await walletOf(buyer2Wallet._id)).toBe(50000);
    expect(await Transaction.countDocuments({ walletId: buyer2Wallet._id, type: 'REFUND' })).toBe(1);
    expect(await TrainingLedgerEntry.countDocuments({ purchase: purchase._id, entryType: 'REFUND', scope: 'lesson' })).toBe(1);
  }, 40000);

  test('buying one lecture keeps the rest of the course locked', async () => {
    const res = await buyLecture(buyerToken, lessonA._id).expect(200);
    expect(res.body.purchase.amount).toBe(99);
    expect(res.body.purchase.scope).toBe('lesson');
    expect(await walletOf(buyerWallet._id)).toBe(90100);

    await play(buyerToken, lessonA._id).expect(200);
    await play(buyerToken, lessonB._id).expect(402);
  }, 30000);

  test('a lecture with price 0 cannot be bought alone', async () => {
    const res = await buyLecture(buyerToken, lessonC._id).expect(400);
    expect(res.body.code).toBe('NOT_SOLD_SEPARATELY');
    expect(await walletOf(buyerWallet._id)).toBe(90100);
  }, 30000);

  test('a free lecture cannot be bought', async () => {
    const res = await buyLecture(buyerToken, freeLesson._id).expect(400);
    expect(res.body.code).toBe('FREE_LESSON');
  }, 30000);

  test('buying the course unlocks every remaining lecture', async () => {
    const res = await buyCourse(buyerToken, { expectedAmountPaise: 49900 }).expect(200);
    expect(res.body.purchase.scope).toBe('course');
    expect(res.body.purchase.amount).toBe(499);
    expect(await walletOf(buyerWallet._id)).toBe(40200);

    for (const lecture of [lessonA, lessonB, lessonC, freeLesson]) {
      await play(buyerToken, lecture._id).expect(200);
    }

    const detail = await request(app)
      .get(`/api/v1/training/courses/${course._id}`)
      .set({ Authorization: `Bearer ${buyerToken}` })
      .expect(200);
    expect(detail.body.purchased).toBe(true);
    expect(detail.body.lessons.every((l) => l.locked === false)).toBe(true);
  }, 30000);

  test('a lecture cannot be bought once the full course is owned', async () => {
    const res = await buyLecture(buyerToken, lessonB._id).expect(409);
    expect(res.body.code).toBe('COURSE_ALREADY_OWNED');
    expect(await walletOf(buyerWallet._id)).toBe(40200);
  }, 30000);

  test('refunding the course keeps separately bought lectures', async () => {
    const purchase = await Purchase.findOne({ user: buyer._id, lesson: null });
    expect(purchase).toBeTruthy();

    await request(app)
      .put(`/api/v1/training/admin/purchases/${purchase._id}/refund`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    expect(await walletOf(buyerWallet._id)).toBe(90100);
    await play(buyerToken, lessonA._id).expect(200); // bought alone, kept
    await play(buyerToken, lessonB._id).expect(402); // only the bundle covered it
  }, 40000);

  test('the purchase ledger records both scopes', async () => {
    const rows = await TrainingLedgerEntry.find({ user: buyer._id, entryType: 'PURCHASE' }).lean();
    const scopes = rows.map((r) => r.scope).sort();
    expect(scopes).toEqual(['course', 'lesson']);

    const lessonRow = rows.find((r) => r.scope === 'lesson');
    expect(String(lessonRow.lesson)).toBe(String(lessonA._id));
    expect(lessonRow.amount).toBe(99);
  }, 20000);

  test('the admin purchase list shows the lecture sale', async () => {
    const res = await request(app)
      .get(`/api/v1/training/manage/purchases?scope=lesson&courseId=${course._id}`)
      .set({ Authorization: `Bearer ${adminToken}` })
      .expect(200);

    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((p) => p.scope === 'lesson')).toBe(true);
    expect(res.body.items.some((p) => p.lesson?.title === 'Lecture A')).toBe(true);
  }, 30000);
});
