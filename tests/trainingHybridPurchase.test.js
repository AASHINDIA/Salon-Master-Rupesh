import crypto from 'crypto';
import request from 'supertest';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import {
  Wallet,
  Transaction,
  LedgerEntry,
  TrainingLedgerEntry,
  TrainingPaymentOrder,
  WebhookEvent,
} from '../src/models/index.js';
import MainUser from '../src/Modal/Users/User.js';
import Course from '../src/Modal/Training/Course.js';
import Lesson from '../src/Modal/Training/Lesson.js';
import { Purchase } from '../src/Modal/Training/Engagement.js';
import { config } from '../src/Config/index.js';
import {
  splitPayment,
  allocateItems,
  PAYMENT_MODES,
} from '../src/Utils/training/paymentSplit.js';
import {
  setTrainingGateway,
  resetTrainingGateway,
} from '../src/services/trainingGateway.js';
import {
  processTrainingOrderExpiry,
  repairStuckTrainingHolds,
} from '../src/services/trainingPayments.js';
import { holdWallet, releaseHold } from '../src/modules/wallet/service.js';
import { withTransaction } from '../src/core/transaction.js';

let app;

const testKeySecret = config.razorpay.keySecret || 'test_key_secret';
const testWebhookSecret = config.razorpay.webhookSecret || 'test_webhook_secret';

// ---- deterministic fake Razorpay gateway (never touches live Razorpay) ----
let gatewayEnabled = true;
let refundMode = 'ok';
let orderSeq = 0;
let refundSeq = 0;
let paymentSeq = 0;
const gatewayCalls = {
  createOrder: [],
  fetchPayment: [],
  capturePayment: [],
  createRefund: [],
};
const gatewayPayments = new Map();

const resetGatewayState = () => {
  gatewayEnabled = true;
  refundMode = 'ok';
  gatewayCalls.createOrder.length = 0;
  gatewayCalls.fetchPayment.length = 0;
  gatewayCalls.capturePayment.length = 0;
  gatewayCalls.createRefund.length = 0;
  gatewayPayments.clear();
};

const registerPayment = (paymentId, orderId, amount, status = 'captured') => {
  gatewayPayments.set(paymentId, {
    id: paymentId,
    order_id: orderId,
    amount,
    currency: 'INR',
    status,
  });
};

const hmac = (secret, value) =>
  crypto.createHmac('sha256', secret).update(value).digest('hex');

const signPayment = (orderId, paymentId) =>
  hmac(testKeySecret, `${orderId}|${paymentId}`);

const signWebhook = (rawBody) => hmac(testWebhookSecret, rawBody);

const fakeGateway = {
  configured: () => gatewayEnabled,
  keyId: () => (gatewayEnabled ? 'rzp_test_fake_key' : null),
  createOrder: async (options) => {
    gatewayCalls.createOrder.push(options);
    return {
      id: `order_fake_${++orderSeq}`,
      amount: options.amount,
      currency: options.currency || 'INR',
      receipt: options.receipt,
      status: 'created',
    };
  },
  fetchPayment: async (paymentId) => {
    gatewayCalls.fetchPayment.push(paymentId);
    const entity = gatewayPayments.get(paymentId);
    if (!entity) throw new Error('Payment not found in fake gateway');
    return { ...entity };
  },
  capturePayment: async (paymentId, amount, currency = 'INR') => {
    gatewayCalls.capturePayment.push({ paymentId, amount, currency });
    const existing = gatewayPayments.get(paymentId) || { id: paymentId };
    const updated = { ...existing, amount, currency, status: 'captured' };
    gatewayPayments.set(paymentId, updated);
    return updated;
  },
  createRefund: async (paymentId, options = {}) => {
    gatewayCalls.createRefund.push({ paymentId, ...options });
    if (refundMode === 'fail') throw new Error('Fake gateway refund failure');
    return {
      id: `rfnd_fake_${++refundSeq}`,
      payment_id: paymentId,
      amount: options.amount,
      status: 'processed',
    };
  },
  fetchRefund: async (refundId) => ({ id: refundId, status: 'processed' }),
  verifySignature: ({ orderId, paymentId, signature }) =>
    signature === signPayment(orderId, paymentId),
  verifyWebhook: (rawBody, signature) =>
    Boolean(signature) && signature === signWebhook(rawBody),
};

// ---- fixtures ----
const sign = (user, role) =>
  jwt.sign({ id: user._id.toString(), email: user.email, role }, config.jwt.secret, {
    expiresIn: '1h',
  });

let phoneSeq = 0;
const makeUser = async (label, domain_type = 'worker') => {
  phoneSeq += 1;
  return MainUser.create({
    name: `Hybrid ${label}`,
    email: `hybrid-${label}-${uuidv4()}@example.com`,
    whatsapp_number: `+9188777${String(10000 + phoneSeq).slice(-5)}`,
    whatsappOptIn: true,
    domain_type,
    imported: true,
  });
};

const makeWallet = (user, balance, heldBalance = 0) => Wallet.create({
  userId: user._id,
  balance,
  heldBalance,
  currency: 'INR',
  status: 'ACTIVE',
});

const auth = (token) => ({ Authorization: `Bearer ${token}` });

let courseA;
let courseB;
let courseFree;
let lessonB1;
let lessonB2;
let admin;
let adminToken;

const identities = {};
const createdWebhookEvents = [];

const addUser = async (key, balance, heldBalance = 0) => {
  const user = await makeUser(key);
  const token = sign(user, 'worker');
  const wallet = await makeWallet(user, balance, heldBalance);
  identities[key] = { user, token, wallet };
  return identities[key];
};

const cartOf = () => [
  { type: 'course', id: String(courseA._id) },
  { type: 'lesson', id: String(lessonB1._id) },
];

const quote = (token, items) => request(app)
  .post('/api/v1/training/purchase/quote')
  .set(auth(token))
  .send({ items });

const quoteBody = (token, body) => request(app)
  .post('/api/v1/training/purchase/quote')
  .set(auth(token))
  .send(body);

const createOrder = (token, body) => request(app)
  .post('/api/v1/training/purchase/order')
  .set(auth(token))
  .send(body);

const failOrder = (token, orderId, body = {}) => request(app)
  .post(`/api/v1/training/purchase/order/${orderId}/fail`)
  .set(auth(token))
  .send(body);

const verifyOrder = (token, orderId, body) => request(app)
  .post(`/api/v1/training/purchase/order/${orderId}/verify`)
  .set(auth(token))
  .send(body);

const getOrder = (token, orderId) => request(app)
  .get(`/api/v1/training/purchase/order/${orderId}`)
  .set(auth(token));

const cancelOrder = (token, orderId) => request(app)
  .post(`/api/v1/training/purchase/order/${orderId}/cancel`)
  .set(auth(token))
  .send({});

const postWebhook = (rawBody, signature, eventId) => {
  const req = request(app)
    .post('/api/v1/training/purchase/webhook/razorpay')
    .set('Content-Type', 'application/json');
  if (signature !== undefined) req.set('x-razorpay-signature', signature);
  if (eventId) {
    req.set('x-razorpay-event-id', eventId);
    createdWebhookEvents.push(eventId);
  }
  return req.send(rawBody);
};

const payAndVerify = async (token, orderBody, { paymentId }) => {
  const orderRes = await createOrder(token, orderBody).expect(201);
  const order = orderRes.body.order;
  const paymentAmount = order.amount;
  registerPayment(paymentId, order.razorpayOrderId, paymentAmount, 'captured');
  const res = await verifyOrder(token, order.id, {
    razorpayOrderId: order.razorpayOrderId,
    razorpayPaymentId: paymentId,
    razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
  }).expect(200);
  return { order, response: res.body };
};

describe('Training hybrid (wallet + Razorpay) purchases', () => {
  beforeAll(async () => {
    const { default: appModule } = await import('../src/app.js');
    app = appModule;
    resetGatewayState();
    setTrainingGateway(fakeGateway);

    const base = {
      status: 'published',
      publishAt: new Date(Date.now() - 60_000),
    };
    courseA = await Course.create({
      ...base,
      category: 'masterclass',
      format: 'series',
      title: `Hybrid course A ${uuidv4()}`,
      description: 'Hybrid cart course A',
      price: 300,
    });
    courseB = await Course.create({
      ...base,
      category: 'masterclass',
      format: 'series',
      title: `Hybrid course B ${uuidv4()}`,
      description: 'Hybrid cart course B',
      price: 200,
    });
    courseFree = await Course.create({
      ...base,
      category: 'free',
      format: 'series',
      title: `Hybrid free course ${uuidv4()}`,
      description: 'Free course',
      price: 0,
    });
    const lessonBase = { ...base, isFree: false, meetLink: 'https://example.com/live' };
    lessonB1 = await Lesson.create({
      ...lessonBase, course: courseB._id, title: 'Hybrid B1', price: 100,
    });
    lessonB2 = await Lesson.create({
      ...lessonBase, course: courseB._id, title: 'Hybrid B2', price: 50,
    });

    await addUser('hybrid', 25001);
    await addUser('webhook', 25001);
    await addUser('concurrent', 25001);
    await addUser('zero', 0);
    await addUser('wallet', 100000);
    await addUser('held', 10000, 50000);
    await addUser('race', 25001);
    await addUser('late', 25001);
    await addUser('latePoor', 25001);
    await addUser('failRetry', 25001);
    await addUser('verifyProof', 25001);
    await addUser('price', 25001);
    await addUser('refund', 25001);
    await addUser('single', 25001);
    await addUser('stale', 25001);
    await addUser('config', 25001);
    await addUser('failApi', 25001);
    await addUser('failedPaid', 25001);
    await addUser('failRzpOnly', 0);
    await addUser('splitCustom', 25001);
    await addUser('splitGateway', 25001);
    await addUser('splitAdjust', 39950);
    await addUser('lateFail', 25001);
    await addUser('repairLegacy', 25001);
    await addUser('legacyKey', 25001);
    await addUser('staleWalletFull', 40000);

    admin = await makeUser('admin', 'superadmin');
    adminToken = sign(admin, 'superadmin');
  }, 60000);

  afterAll(async () => {
    resetTrainingGateway();
    resetGatewayState();

    const userIds = [...Object.values(identities).map((entry) => entry.user._id), admin?._id]
      .filter(Boolean);
    const walletIds = (await Wallet.find({ userId: { $in: userIds } }).lean())
      .map((wallet) => wallet._id);
    await Transaction.deleteMany({ walletId: { $in: walletIds } });
    await LedgerEntry.deleteMany({ walletId: { $in: walletIds } });
    await Wallet.deleteMany({ userId: { $in: userIds } });
    await Purchase.deleteMany({ user: { $in: userIds } });
    await TrainingLedgerEntry.deleteMany({ user: { $in: userIds } });
    await TrainingPaymentOrder.deleteMany({ user: { $in: userIds } });
    if (createdWebhookEvents.length) {
      await WebhookEvent.deleteMany({ eventId: { $in: createdWebhookEvents } });
    }
    const courseIds = [courseA?._id, courseB?._id, courseFree?._id].filter(Boolean);
    if (courseIds.length) {
      await Lesson.deleteMany({ course: { $in: courseIds } });
      await Course.deleteMany({ _id: { $in: courseIds } });
    }
    await MainUser.deleteMany({ _id: { $in: userIds } });
  }, 60000);

  beforeEach(() => {
    refundMode = 'ok';
  });

  test('split math is exact, deterministic and caps the wallet at the total', () => {
    const walletMode = splitPayment({ totalPaise: 40000, walletBalancePaise: 100000 });
    expect(walletMode).toMatchObject({
      mode: PAYMENT_MODES.WALLET,
      totalPaise: 40000,
      walletPaise: 40000,
      gatewayPaise: 0,
      walletAfterPaise: 60000,
    });

    const hybrid = splitPayment({ totalPaise: 40000, walletBalancePaise: 25001 });
    expect(hybrid).toMatchObject({
      mode: PAYMENT_MODES.HYBRID,
      totalPaise: 40000,
      walletPaise: 25001,
      gatewayPaise: 14999,
      walletAfterPaise: 0,
    });

    const gatewayOnly = splitPayment({ totalPaise: 40000, walletBalancePaise: 0 });
    expect(gatewayOnly).toMatchObject({
      mode: PAYMENT_MODES.RAZORPAY,
      walletPaise: 0,
      gatewayPaise: 40000,
    });

    const items = [
      { key: 'course:a', pricePaise: 30000 },
      { key: 'lesson:b', pricePaise: 10000 },
    ];
    const allocated = allocateItems(items, 25001);
    expect(allocated[0]).toMatchObject({
      key: 'course:a', walletPaise: 18751, gatewayPaise: 11249,
    });
    expect(allocated[1]).toMatchObject({
      key: 'lesson:b', walletPaise: 6250, gatewayPaise: 3750,
    });
    expect(allocated.reduce((sum, row) => sum + row.walletPaise, 0)).toBe(25001);
    expect(allocated.reduce((sum, row) => sum + row.gatewayPaise, 0)).toBe(14999);
    expect(allocateItems(items, 25001)).toEqual(allocated);
    for (const row of allocated) {
      expect(row.walletPaise).toBeGreaterThanOrEqual(0);
      expect(row.walletPaise).toBeLessThanOrEqual(row.pricePaise);
    }
  });

  test('quote shows total, wallet portion and remaining gateway amount without moving money', async () => {
    const { token, user, wallet } = identities.held;
    const res = await quote(token, cartOf()).expect(200);

    expect(res.body.totalPaise).toBe(40000);
    expect(res.body.split).toMatchObject({
      mode: 'HYBRID',
      totalPaise: 40000,
      walletPaise: 10000,
      gatewayPaise: 30000,
      walletAfterPaise: 0,
      gatewayConfigured: true,
    });
    expect(res.body.split.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'course', id: String(courseA._id), pricePaise: 30000,
        walletPaise: 7500, gatewayPaise: 22500,
      }),
      expect.objectContaining({
        type: 'lesson', id: String(lessonB1._id), pricePaise: 10000,
        walletPaise: 2500, gatewayPaise: 7500,
      }),
    ]));
    expect(res.body.wallet).toMatchObject({ balance: 10000, heldBalance: 50000 });
    expect(res.body.canPay).toBe(false);
    expect(res.body.canCheckout).toBe(true);
    expect(res.body.shortfallPaise).toBe(30000);

    // Held balance is preserved; quote never moves money.
    const freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(10000);
    expect(freshWallet.heldBalance).toBe(50000);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(0);
    expect(await Purchase.countDocuments({ user: user._id })).toBe(0);

    const hybridQuote = await quote(identities.hybrid.token, cartOf()).expect(200);
    expect(hybridQuote.body.split).toMatchObject({
      mode: 'HYBRID',
      walletPaise: 25001,
      gatewayPaise: 14999,
      items: expect.arrayContaining([
        expect.objectContaining({
          type: 'course', walletPaise: 18751, gatewayPaise: 11249,
        }),
        expect.objectContaining({
          type: 'lesson', walletPaise: 6250, gatewayPaise: 3750,
        }),
      ]),
    });
  });

  test('wallet-only carts return WALLET mode and still use /purchase/wallet', async () => {
    const { token, wallet } = identities.wallet;
    gatewayEnabled = false;
    try {
      const orderRes = await createOrder(token, { items: cartOf() }).expect(200);
      expect(orderRes.body).toMatchObject({
        mode: 'WALLET',
        requiresGateway: false,
        totalPaise: 40000,
        nextAction: 'PAY_WITH_WALLET',
      });
      expect(orderRes.body.split).toMatchObject({
        walletPaise: 40000,
        gatewayPaise: 0,
        gatewayConfigured: false,
      });
      expect(await TrainingPaymentOrder.countDocuments({ user: identities.wallet.user._id })).toBe(0);
      expect(gatewayCalls.createOrder).toHaveLength(0);

      const buyRes = await request(app)
        .post('/api/v1/training/purchase/wallet')
        .set(auth(token))
        .send({ items: cartOf(), expectedAmountPaise: 40000 })
        .expect(200);
      expect(buyRes.body.purchases).toHaveLength(2);
      expect(buyRes.body.totalPaise).toBe(40000);
      expect((await Wallet.findById(wallet._id).lean()).balance).toBe(60000);
    } finally {
      gatewayEnabled = true;
    }
  });

  test('gateway-not-configured blocks only carts that need a gateway payment', async () => {
    const { token, user, wallet } = identities.config;
    gatewayEnabled = false;
    try {
      const quoteRes = await quote(token, cartOf()).expect(200);
      expect(quoteRes.body.split.gatewayConfigured).toBe(false);
      expect(quoteRes.body.canCheckout).toBe(false);

      const res = await createOrder(token, { items: cartOf() }).expect(503);
      expect(res.body.code).toBe('GATEWAY_NOT_CONFIGURED');
      expect(await TrainingPaymentOrder.countDocuments({ user: user._id })).toBe(0);
      expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(0);
      expect((await Wallet.findById(wallet._id).lean()).balance).toBe(25001);
      expect(gatewayCalls.createOrder).toHaveLength(0);
    } finally {
      gatewayEnabled = true;
    }
  });

  test('hybrid checkout holds the wallet part and charges only the gateway remainder', async () => {
    const { token, user, wallet } = identities.hybrid;
    const orderRes = await createOrder(token, {
      items: cartOf(),
      expectedAmountPaise: 40000,
      expectedGatewayPaise: 14999,
      idempotencyKey: 'hybrid-main-key-1',
    }).expect(201);

    const order = orderRes.body.order;
    expect(orderRes.body.mode).toBe('HYBRID');
    expect(order).toMatchObject({
      status: 'CREATED',
      amount: 14999,
      currency: 'INR',
    });
    expect(order.razorpayOrderId).toMatch(/^order_fake_/);
    expect(orderRes.body.split).toMatchObject({
      mode: 'HYBRID',
      totalPaise: 40000,
      walletPaise: 25001,
      gatewayPaise: 14999,
      gatewayConfigured: true,
    });
    expect(orderRes.body.wallet).toMatchObject({ balance: 0, heldBalance: 25001 });
    expect(gatewayCalls.createOrder).toHaveLength(1);
    expect(gatewayCalls.createOrder[0]).toMatchObject({
      amount: 14999,
      currency: 'INR',
    });
    expect(gatewayCalls.createOrder[0].amount).not.toBe(40000);
    expect(gatewayCalls.createOrder[0]).not.toHaveProperty('expires_at');

    const heldWallet = await Wallet.findById(wallet._id).lean();
    expect(heldWallet.balance).toBe(0);
    expect(heldWallet.heldBalance).toBe(25001);
    const holdTxns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(holdTxns).toHaveLength(1);
    expect(holdTxns[0]).toMatchObject({
      type: 'HOLD',
      amount: 25001,
      status: 'SUCCESS',
      referenceType: 'TRAINING_ORDER',
      referenceId: order.id,
      idempotencyKey: `training-order-hold:${order.id}`,
    });
    const stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('CREATED');
    expect(stored.razorpayOrderId).toBe(order.razorpayOrderId);
    expect(stored.items).toHaveLength(2);

    // Client retry with the same key returns the same live order.
    const replayOrder = await createOrder(token, {
      items: cartOf(),
      expectedAmountPaise: 40000,
      expectedGatewayPaise: 14999,
      idempotencyKey: 'hybrid-main-key-1',
    }).expect(200);
    expect(replayOrder.body.reused).toBe(true);
    expect(replayOrder.body.order.id).toBe(order.id);
    expect(gatewayCalls.createOrder).toHaveLength(1);
    expect(await TrainingPaymentOrder.countDocuments({ user: user._id })).toBe(1);

    // Verify the captured remainder payment.
    const paymentId = 'pay_hybrid_main_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');
    const verifyRes = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);

    expect(verifyRes.body.alreadyProcessed).toBe(false);
    expect(verifyRes.body.purchases).toHaveLength(2);
    expect(verifyRes.body.payment).toMatchObject({
      mode: 'HYBRID',
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      gatewayPaise: 14999,
      walletPaise: 25001,
    });
    expect(verifyRes.body.order).toMatchObject({ id: order.id, status: 'PAID' });
    expect(verifyRes.body.wallet).toMatchObject({ balance: 0, heldBalance: 0, currency: 'INR' });
    expect(verifyRes.body.split).toMatchObject({
      mode: 'HYBRID',
      totalPaise: 40000,
      walletPaise: 25001,
      gatewayPaise: 14999,
      preference: 'MAX',
      requestedWalletPaise: null,
      items: expect.arrayContaining([
        expect.objectContaining({ type: 'course', walletPaise: 18751, gatewayPaise: 11249 }),
        expect.objectContaining({ type: 'lesson', walletPaise: 6250, gatewayPaise: 3750 }),
      ]),
    });

    const paidWallet = await Wallet.findById(wallet._id).lean();
    expect(paidWallet.balance).toBe(0);
    expect(paidWallet.heldBalance).toBe(0);
    const allTxns = await Transaction.find({ walletId: wallet._id }).sort({ createdAt: 1 }).lean();
    expect(allTxns.map((txn) => txn.type).sort()).toEqual(['CAPTURE', 'HOLD']);
    const captureTxn = allTxns.find((txn) => txn.type === 'CAPTURE');
    expect(captureTxn).toMatchObject({
      amount: 25001,
      status: 'SUCCESS',
      idempotencyKey: `training-order-capture:${order.id}`,
    });

    const purchases = await Purchase.find({ user: user._id }).lean();
    expect(purchases).toHaveLength(2);
    const coursePurchase = purchases.find((row) => !row.lesson);
    const lessonPurchase = purchases.find((row) => row.lesson);
    expect(coursePurchase).toMatchObject({
      status: 'paid',
      amount: 300,
      paymentSource: 'HYBRID',
      walletPaise: 18751,
      gatewayPaise: 11249,
      paymentOrder: stored._id,
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
    });
    expect(coursePurchase.paymentIds).toContain(`${order.id}:course:${courseA._id}`);
    expect(lessonPurchase).toMatchObject({
      status: 'paid',
      amount: 100,
      paymentSource: 'HYBRID',
      walletPaise: 6250,
      gatewayPaise: 3750,
    });
    expect(lessonPurchase.paymentIds).toContain(`${order.id}:lesson:${lessonB1._id}`);

    const ledger = await TrainingLedgerEntry.find({
      user: user._id,
      entryType: 'PURCHASE',
    }).lean();
    expect(ledger).toHaveLength(2);
    for (const row of ledger) {
      expect(row.source).toBe('HYBRID');
      expect(row.paymentId).toBe(paymentId);
      expect(row.walletTxnId).toBe(captureTxn.txnId);
      expect(row.razorpayOrderId).toBe(order.razorpayOrderId);
    }
    expect(ledger.reduce((sum, row) => sum + row.walletPaise, 0)).toBe(25001);
    expect(ledger.reduce((sum, row) => sum + row.gatewayPaise, 0)).toBe(14999);

    // Idempotent verify replay: no second capture, grant or ledger row.
    const fetchCallsBefore = gatewayCalls.fetchPayment.length;
    const replayVerify = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);
    expect(replayVerify.body.alreadyProcessed).toBe(true);
    expect(replayVerify.body.idempotentReplay).toBe(true);
    expect(replayVerify.body.purchases).toHaveLength(2);
    expect(gatewayCalls.fetchPayment.length).toBe(fetchCallsBefore);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
    expect(await TrainingLedgerEntry.countDocuments({ user: user._id, entryType: 'PURCHASE' })).toBe(2);
    expect(await Purchase.countDocuments({ user: user._id })).toBe(2);

    const statusRes = await getOrder(token, order.id).expect(200);
    expect(statusRes.body.alreadyPaid).toBe(true);
    expect(statusRes.body.order.status).toBe('PAID');
    expect(statusRes.body.refunds).toEqual([]);
  }, 40000);

  test('razorpay-only checkout charges the full total and never touches the wallet', async () => {
    const { token, user, wallet } = identities.zero;
    const quoteRes = await quote(token, cartOf()).expect(200);
    expect(quoteRes.body.split).toMatchObject({
      mode: 'RAZORPAY',
      walletPaise: 0,
      gatewayPaise: 40000,
    });
    expect(quoteRes.body.wallet).toMatchObject({ balance: 0, heldBalance: 0 });

    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    expect(orderRes.body.mode).toBe('RAZORPAY');
    expect(orderRes.body.order.amount).toBe(40000);
    expect(orderRes.body.split).toMatchObject({
      mode: 'RAZORPAY', walletPaise: 0, gatewayPaise: 40000,
    });
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(0);

    const paymentId = 'pay_zero_only_1';
    registerPayment(paymentId, orderRes.body.order.razorpayOrderId, 40000, 'captured');
    const verifyRes = await verifyOrder(token, orderRes.body.order.id, {
      razorpayOrderId: orderRes.body.order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(orderRes.body.order.razorpayOrderId, paymentId),
    }).expect(200);

    expect(verifyRes.body.purchases).toHaveLength(2);
    const purchases = await Purchase.find({ user: user._id }).lean();
    expect(purchases).toHaveLength(2);
    for (const row of purchases) {
      expect(row.paymentSource).toBe('RAZORPAY');
      expect(row.walletPaise).toBe(0);
      expect(row.gatewayPaise).toBe(Math.round(row.amount * 100));
    }
    const ledger = await TrainingLedgerEntry.find({ user: user._id }).lean();
    expect(ledger).toHaveLength(2);
    for (const row of ledger) {
      expect(row.source).toBe('RAZORPAY');
      expect(row.walletPaise).toBe(0);
    }
    expect(ledger.reduce((sum, row) => sum + row.gatewayPaise, 0)).toBe(40000);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(0);
    const freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(0);
  }, 40000);

  test('razorpay webhook settles once, verifies signature and deduplicates events', async () => {
    const { token, user, wallet } = identities.webhook;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;
    const paymentId = 'pay_webhook_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');

    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: order.razorpayOrderId,
            amount: 14999,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });

    // Invalid signature is rejected before any state changes.
    const bad = await postWebhook(raw, 'not_a_valid_signature', 'evt_bad_sig_1').expect(400);
    expect(bad.body.success).toBe(false);
    expect((await TrainingPaymentOrder.findById(order.id).lean()).status).toBe('CREATED');
    expect(await WebhookEvent.countDocuments({ eventId: 'evt_bad_sig_1' })).toBe(0);

    createdWebhookEvents.push('evt_capture_ok_1');
    const ok = await postWebhook(raw, signWebhook(raw), 'evt_capture_ok_1').expect(200);
    expect(ok.body.success).toBe(true);

    const settled = await TrainingPaymentOrder.findById(order.id).lean();
    expect(settled.status).toBe('PAID');
    expect(settled.razorpayPaymentId).toBe(paymentId);
    expect(await Purchase.countDocuments({ user: user._id })).toBe(2);
    expect(await TrainingLedgerEntry.countDocuments({
      user: user._id, entryType: 'PURCHASE', source: 'HYBRID',
    })).toBe(2);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
    expect((await Wallet.findById(wallet._id).lean()).heldBalance).toBe(0);
    expect((await WebhookEvent.findOne({ eventId: 'evt_capture_ok_1' }).lean()).status).toBe('PROCESSED');

    // Same event id delivered again is a no-op.
    const dup = await postWebhook(raw, signWebhook(raw), 'evt_capture_ok_1').expect(200);
    expect(dup.body.duplicate).toBe(true);
    expect(await Purchase.countDocuments({ user: user._id })).toBe(2);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
    expect(await TrainingLedgerEntry.countDocuments({ user: user._id })).toBe(2);

    // Verify called after webhook settlement is idempotent too.
    const verifyRes = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);
    expect(verifyRes.body.idempotentReplay).toBe(true);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
  }, 40000);

  test('verify and webhook arriving together settle a payment once', async () => {
    const { token, user, wallet } = identities.concurrent;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;
    const paymentId = 'pay_concurrent_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');

    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: order.razorpayOrderId,
            amount: 14999,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    createdWebhookEvents.push('evt_concurrent_1');

    const [verifyRes, webhookRes] = await Promise.all([
      verifyOrder(token, order.id, {
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
      }),
      postWebhook(raw, signWebhook(raw), 'evt_concurrent_1'),
    ]);
    expect(verifyRes.status).toBe(200);
    expect(webhookRes.status).toBe(200);

    expect(await Purchase.countDocuments({ user: user._id })).toBe(2);
    expect(await TrainingLedgerEntry.countDocuments({
      user: user._id, entryType: 'PURCHASE',
    })).toBe(2);
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['CAPTURE', 'HOLD']);
    const freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(0);
    expect((await TrainingPaymentOrder.findById(order.id).lean()).status).toBe('PAID');
  }, 40000);

  test('payment.failed releases the wallet hold immediately and allows a same-key retry', async () => {
    const { token, user, wallet } = identities.failRetry;
    const orderRes = await createOrder(token, {
      items: cartOf(),
      idempotencyKey: 'payment-failed-retry-key',
    }).expect(201);
    const order = orderRes.body.order;
    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(25001);

    const failedRaw = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_failed_attempt_1',
            order_id: order.razorpayOrderId,
            amount: 14999,
            currency: 'INR',
            status: 'failed',
            error_description: 'Card declined',
          },
        },
      },
    });
    createdWebhookEvents.push('evt_payment_failed_1');
    await postWebhook(failedRaw, signWebhook(failedRaw), 'evt_payment_failed_1').expect(200);

    const afterFail = await TrainingPaymentOrder.findById(order.id).lean();
    expect(afterFail.status).toBe('FAILED');
    expect(afterFail.failureReason).toBe('Card declined');
    expect(afterFail.lastFailedPaymentId).toBe('pay_failed_attempt_1');
    expect(afterFail.clientKey).toBeUndefined();
    expect(afterFail.razorpayPaymentId).toBeUndefined();
    expect(await Purchase.countDocuments({ user: user._id })).toBe(0);

    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(freshWallet.heldBalance).toBe(0);
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['HOLD', 'RELEASE']);

    // Duplicate failure webhook delivery with a new event id is idempotent.
    createdWebhookEvents.push('evt_payment_failed_2');
    await postWebhook(failedRaw, signWebhook(failedRaw), 'evt_payment_failed_2').expect(200);
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);

    // Retry with the same idempotencyKey starts a brand-new order.
    const retryOrderRes = await createOrder(token, {
      items: cartOf(),
      idempotencyKey: 'payment-failed-retry-key',
    }).expect(201);
    expect(retryOrderRes.body.order.id).not.toBe(order.id);
    expect(retryOrderRes.body.order.status).toBe('CREATED');
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(25001);

    const retryPaymentId = 'pay_failed_retry_ok_1';
    registerPayment(retryPaymentId, retryOrderRes.body.order.razorpayOrderId, 14999, 'captured');
    const verifyRes = await verifyOrder(token, retryOrderRes.body.order.id, {
      razorpayOrderId: retryOrderRes.body.order.razorpayOrderId,
      razorpayPaymentId: retryPaymentId,
      razorpaySignature: signPayment(retryOrderRes.body.order.razorpayOrderId, retryPaymentId),
    }).expect(200);
    expect(verifyRes.body.purchases).toHaveLength(2);
    expect((await TrainingPaymentOrder.findById(retryOrderRes.body.order.id).lean()).status).toBe('PAID');
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(0);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(4);
  }, 40000);

  test('POST /purchase/order/:id/fail releases the hold once, returns wallet and protects paid orders', async () => {
    const { token, wallet } = identities.failApi;
    const orderRes = await createOrder(token, {
      items: cartOf(),
      idempotencyKey: 'fail-api-key-1',
    }).expect(201);
    const order = orderRes.body.order;
    expect(orderRes.body.wallet).toMatchObject({ balance: 0, heldBalance: 25001 });

    const wrongUser = await failOrder(identities.hybrid.token, order.id, { reason: 'nope' }).expect(404);
    expect(wrongUser.body.code).toBe('ORDER_NOT_FOUND');
    const invalidId = await failOrder(token, 'not-an-object-id', {}).expect(400);
    expect(invalidId.body.code).toBe('INVALID_ORDER_ID');

    const failed = await failOrder(token, order.id, {
      reason: 'Checkout dismissed',
      razorpayPaymentId: 'pay_fail_api_attempt',
    }).expect(200);
    expect(failed.body).toMatchObject({
      outcome: 'failed',
      alreadyFailed: false,
      idempotentReplay: false,
      failureReason: 'Checkout dismissed',
    });
    expect(failed.body.order).toMatchObject({ id: order.id, status: 'FAILED' });
    expect(failed.body.wallet).toMatchObject({ balance: 25001, heldBalance: 0, currency: 'INR' });
    expect(failed.body.split).toMatchObject({ walletPaise: 25001, gatewayPaise: 14999 });

    const stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('FAILED');
    expect(stored.lastFailedPaymentId).toBe('pay_fail_api_attempt');
    expect(stored.clientKey).toBeUndefined();

    // Repeating /fail is idempotent: no double release or extra transactions.
    const repeat = await failOrder(token, order.id, { reason: 'Retry tap' }).expect(200);
    expect(repeat.body).toMatchObject({
      outcome: 'already-failed',
      alreadyFailed: true,
      idempotentReplay: true,
    });
    expect(repeat.body.order.status).toBe('FAILED');
    expect(repeat.body.wallet).toMatchObject({ balance: 25001, heldBalance: 0 });
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['HOLD', 'RELEASE']);

    // The released hold is accounted as fully used: a manual second release
    // with a different idempotency key must fail.
    await expect(withTransaction((session) => releaseHold(
      wallet._id, 25001, stored.walletHoldTxnId, session,
      { idempotencyKey: 'manual-release-after-fail' },
    ))).rejects.toThrow(/already fully used/i);

    // Retrying with the same key starts fresh without duplicate-key errors.
    const next = await createOrder(token, {
      items: cartOf(),
      idempotencyKey: 'fail-api-key-1',
    }).expect(201);
    expect(next.body.order.id).not.toBe(order.id);

    // Paid order: /fail must never modify it.
    const paid = identities.failedPaid;
    const paidOrderRes = await createOrder(paid.token, { items: cartOf() }).expect(201);
    const paidOrder = paidOrderRes.body.order;
    const paidPaymentId = 'pay_failed_paid_ok';
    registerPayment(paidPaymentId, paidOrder.razorpayOrderId, 14999, 'captured');
    await verifyOrder(paid.token, paidOrder.id, {
      razorpayOrderId: paidOrder.razorpayOrderId,
      razorpayPaymentId: paidPaymentId,
      razorpaySignature: signPayment(paidOrder.razorpayOrderId, paidPaymentId),
    }).expect(200);
    const conflict = await failOrder(paid.token, paidOrder.id, { reason: 'late failure' }).expect(409);
    expect(conflict.body.code).toBe('ORDER_ALREADY_PAID');
    expect((await TrainingPaymentOrder.findById(paidOrder.id).lean()).status).toBe('PAID');
    expect((await Wallet.findById(paid.wallet._id).lean()).heldBalance).toBe(0);

    // Razorpay-only failed order has no wallet side effects.
    const rzp = identities.failRzpOnly;
    const rzpOrderRes = await createOrder(rzp.token, { items: cartOf() }).expect(201);
    const rzpFail = await failOrder(rzp.token, rzpOrderRes.body.order.id, { reason: 'Declined' }).expect(200);
    expect(rzpFail.body.order.status).toBe('FAILED');
    expect(rzpFail.body.wallet).toMatchObject({ balance: 0, heldBalance: 0 });
    expect(await Transaction.countDocuments({ walletId: rzp.wallet._id })).toBe(0);
  }, 60000);

  test('late captured payment after /fail collects from the restored balance and grants once', async () => {
    const { token, user, wallet } = identities.lateFail;
    const orderRes = await createOrder(token, {
      items: cartOf(),
      idempotencyKey: 'late-fail-order-1',
    }).expect(201);
    const order = orderRes.body.order;
    await failOrder(token, order.id, { reason: 'Card declined' }).expect(200);
    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet).toMatchObject({ balance: 25001, heldBalance: 0 });

    // Razorpay capture webhook arrives late for the same failed order.
    const paymentId = 'pay_late_after_fail_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: order.razorpayOrderId,
            amount: 14999,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    createdWebhookEvents.push('evt_late_after_fail_1');
    await postWebhook(raw, signWebhook(raw), 'evt_late_after_fail_1').expect(200);

    const stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('PAID');
    expect(await Purchase.countDocuments({ user: user._id })).toBe(2);
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(0);
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['DEBIT', 'HOLD', 'RELEASE']);
  }, 40000);

  test('cart changed before settlement refunds only the gateway part and restores the wallet', async () => {
    const { token, user, wallet } = identities.race;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;

    // Another purchase beats settlement and already owns the lecture.
    await Purchase.create({
      user: user._id,
      course: courseB._id,
      lesson: lessonB1._id,
      scope: 'lesson',
      amount: 100,
      status: 'paid',
      paymentSource: 'WALLET',
      walletPaise: 10000,
      gatewayPaise: 0,
    });

    const paymentId = 'pay_race_conflict_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');

    refundMode = 'fail';
    const conflict = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(409);
    expect(conflict.body.code).toBe('CART_CHANGED');
    expect(conflict.body.details.refund).toMatchObject({ amountPaise: 14999 });

    let stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('REFUND_PENDING');
    expect(stored.failureReason).toBe('ITEM_ALREADY_OWNED');
    expect(stored.razorpayPaymentId).toBe(paymentId);
    expect(stored.refunds).toHaveLength(1);
    expect(stored.refunds[0]).toMatchObject({
      scope: 'ORDER',
      amountPaise: 14999,
      status: 'FAILED',
    });
    expect(gatewayCalls.createRefund).toHaveLength(1);
    expect(gatewayCalls.createRefund[0]).toMatchObject({
      paymentId,
      amount: 14999,
    });

    // Hold released, wallet restored, no course purchase granted.
    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(freshWallet.heldBalance).toBe(0);
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['HOLD', 'RELEASE']);
    expect(await Purchase.countDocuments({ user: user._id })).toBe(1);
    expect(await Purchase.countDocuments({ user: user._id, course: courseA._id })).toBe(0);
    expect(await TrainingLedgerEntry.countDocuments({ user: user._id })).toBe(0);

    // Retry the failed gateway refund through the expiry/refund job.
    refundMode = 'ok';
    const summary = await processTrainingOrderExpiry({
      now: new Date(Date.now() + 5 * 60 * 1000),
      refundRetryMs: 0,
    });
    expect(summary.refunds).toBeGreaterThanOrEqual(1);

    stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('REFUNDED');
    expect(stored.refunds).toHaveLength(1);
    expect(stored.refunds[0].status).toBe('REFUNDED');
    expect(stored.refunds[0].razorpayRefundId).toMatch(/^rfnd_fake_/);
    expect(gatewayCalls.createRefund).toHaveLength(2);
    expect(gatewayCalls.createRefund[1]).toMatchObject({ paymentId, amount: 14999 });

    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(freshWallet.heldBalance).toBe(0);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);

    // Retrying verify cannot grant access or refund twice.
    const retry = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(409);
    expect(retry.body.code).toBe('CART_CHANGED');
    expect(retry.body.details.refund.status).toBe('REFUNDED');
    expect(gatewayCalls.createRefund).toHaveLength(2);
    expect(await Purchase.countDocuments({ user: user._id, course: courseA._id })).toBe(0);
    expect(await TrainingLedgerEntry.countDocuments({ user: user._id })).toBe(0);

    const statusRes = await getOrder(token, order.id).expect(200);
    expect(statusRes.body.order.status).toBe('REFUNDED');
    expect(statusRes.body.refunds[0].status).toBe('REFUNDED');
  }, 40000);

  test('late payment after hold expiry collects the wallet part from available balance', async () => {
    const { token, user, wallet } = identities.late;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;

    const expiry = await processTrainingOrderExpiry({
      now: new Date(Date.now() + 26 * 60 * 1000),
    });
    expect(expiry.expired).toBeGreaterThanOrEqual(1);

    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(freshWallet.heldBalance).toBe(0);
    expect((await TrainingPaymentOrder.findById(order.id).lean()).status).toBe('EXPIRED');

    const paymentId = 'pay_late_success_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');
    const res = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);

    expect(res.body.purchases).toHaveLength(2);
    const stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('PAID');

    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(0);

    const txns = await Transaction.find({ walletId: wallet._id }).sort({ createdAt: 1 }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['DEBIT', 'HOLD', 'RELEASE']);
    const debitTxn = txns.find((txn) => txn.type === 'DEBIT');
    expect(debitTxn).toMatchObject({
      amount: 25001,
      status: 'SUCCESS',
      referenceType: 'TRAINING_ORDER',
      referenceId: order.id,
      idempotencyKey: `training-order-debit:${order.id}`,
    });
    expect(stored.walletCaptureTxnId).toBe(debitTxn.txnId);

    const ledger = await TrainingLedgerEntry.find({
      user: user._id, entryType: 'PURCHASE',
    }).lean();
    expect(ledger).toHaveLength(2);
    expect(ledger.reduce((sum, row) => sum + row.walletPaise, 0)).toBe(25001);
    expect(ledger.reduce((sum, row) => sum + row.gatewayPaise, 0)).toBe(14999);

    // Replay does not debit the wallet again.
    await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(3);
  }, 40000);

  test('late payment with insufficient wallet refunds the gateway remainder', async () => {
    const { token, user, wallet } = identities.latePoor;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;

    await processTrainingOrderExpiry({ now: new Date(Date.now() + 26 * 60 * 1000) });

    // Spend part of the restored wallet balance before the late payment arrives.
    const buyRes = await request(app)
      .post('/api/v1/training/purchase/wallet')
      .set(auth(token))
      .send({
        items: [{ type: 'lesson', id: String(lessonB2._id) }],
        expectedAmountPaise: 5000,
      })
      .expect(200);
    expect(buyRes.body.purchases).toHaveLength(1);
    expect((await Wallet.findById(wallet._id).lean()).balance).toBe(20001);

    const paymentId = 'pay_late_poor_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');
    const refundCallsBefore = gatewayCalls.createRefund.length;
    const res = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(409);
    expect(res.body.code).toBe('WALLET_PORTION_UNAVAILABLE');
    expect(res.body.details.refund).toMatchObject({ amountPaise: 14999 });

    expect(gatewayCalls.createRefund).toHaveLength(refundCallsBefore + 1);
    expect(gatewayCalls.createRefund[gatewayCalls.createRefund.length - 1]).toMatchObject({
      paymentId,
      amount: 14999,
    });
    const stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('REFUNDED');
    expect(stored.refunds).toHaveLength(1);
    expect(stored.refunds[0]).toMatchObject({ amountPaise: 14999, status: 'REFUNDED' });

    const freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(20001);
    expect(freshWallet.heldBalance).toBe(0);
    expect(await Purchase.countDocuments({ user: user._id })).toBe(1);
    expect(await Purchase.countDocuments({ user: user._id, course: courseA._id })).toBe(0);
    expect(await TrainingLedgerEntry.countDocuments({ user: user._id, course: courseA._id })).toBe(0);
  }, 40000);

  test('verify rejects invalid proof and captures authorized payments only once', async () => {
    const { token, user, wallet } = identities.verifyProof;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;

    // Wrong user.
    const wrongUser = await verifyOrder(identities.hybrid.token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: 'pay_wrong_user',
      razorpaySignature: signPayment(order.razorpayOrderId, 'pay_wrong_user'),
    }).expect(404);
    expect(wrongUser.body.code).toBe('ORDER_NOT_FOUND');

    const badId = await verifyOrder(token, 'not-an-object-id', {}).expect(400);
    expect(badId.body.code).toBe('INVALID_ORDER_ID');

    // Bad signature.
    const paymentBadSig = 'pay_verify_bad_sig';
    registerPayment(paymentBadSig, order.razorpayOrderId, 14999, 'captured');
    const badSig = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentBadSig,
      razorpaySignature: 'deadbeef',
    }).expect(400);
    expect(badSig.body.code).toBe('INVALID_SIGNATURE');

    // Amount mismatch.
    const paymentShort = 'pay_verify_short';
    registerPayment(paymentShort, order.razorpayOrderId, 14000, 'captured');
    const short = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentShort,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentShort),
    }).expect(400);
    expect(short.body.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // Not captured.
    const paymentFailed = 'pay_verify_failed';
    registerPayment(paymentFailed, order.razorpayOrderId, 14999, 'failed');
    const failed = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentFailed,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentFailed),
    }).expect(409);
    expect(failed.body.code).toBe('PAYMENT_NOT_CAPTURED');

    // Payment belongs to a different order.
    const paymentOther = 'pay_verify_other_order';
    registerPayment(paymentOther, 'order_someone_else', 14999, 'captured');
    const other = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentOther,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentOther),
    }).expect(400);
    expect(other.body.code).toBe('PAYMENT_MISMATCH');

    // Nothing changed during the rejected attempts.
    expect((await TrainingPaymentOrder.findById(order.id).lean()).status).toBe('CREATED');
    expect(await Purchase.countDocuments({ user: user._id })).toBe(0);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(1); // only HOLD

    // Authorized payment is captured server-side, then settled.
    const paymentAuth = 'pay_verify_authorized';
    registerPayment(paymentAuth, order.razorpayOrderId, 14999, 'authorized');
    const captureBefore = gatewayCalls.capturePayment.length;
    const ok = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentAuth,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentAuth),
    }).expect(200);
    expect(ok.body.purchases).toHaveLength(2);
    expect(gatewayCalls.capturePayment).toHaveLength(captureBefore + 1);
    expect(gatewayCalls.capturePayment[gatewayCalls.capturePayment.length - 1]).toEqual({
      paymentId: paymentAuth,
      amount: 14999,
      currency: 'INR',
    });
    expect((await TrainingPaymentOrder.findById(order.id).lean()).status).toBe('PAID');
    expect(await Purchase.countDocuments({ user: user._id })).toBe(2);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
  }, 40000);

  test('expected amount/split guards reject stale quotes and prices stay locked to the order', async () => {
    const { token, user, wallet } = identities.price;

    const priceChanged = await createOrder(token, {
      items: cartOf(),
      expectedAmountPaise: 39999,
    }).expect(409);
    expect(priceChanged.body.code).toBe('PRICE_CHANGED');

    const splitChanged = await createOrder(token, {
      items: cartOf(),
      expectedAmountPaise: 40000,
      expectedGatewayPaise: 14000,
    }).expect(409);
    expect(splitChanged.body.code).toBe('SPLIT_CHANGED');

    // A wallet that now covers the full total also invalidates a stale
    // hybrid expectation (gateway part must be checked before wallet-only).
    const full = identities.staleWalletFull;
    const staleGateway = await createOrder(full.token, {
      items: cartOf(),
      expectedAmountPaise: 40000,
      expectedGatewayPaise: 14999,
    }).expect(409);
    expect(staleGateway.body.code).toBe('SPLIT_CHANGED');
    expect(staleGateway.body.details).toMatchObject({
      expectedGatewayPaise: 14999,
      mode: 'WALLET', walletPaise: 40000, gatewayPaise: 0, valid: true,
    });
    expect(staleGateway.body.details).not.toHaveProperty('split');
    expect(await TrainingPaymentOrder.countDocuments({ user: full.user._id })).toBe(0);
    expect((await Wallet.findById(full.wallet._id).lean())).toMatchObject({
      balance: 40000, heldBalance: 0,
    });
    const walletOnly = await createOrder(full.token, {
      items: cartOf(),
      expectedAmountPaise: 40000,
      expectedGatewayPaise: 0,
      expectedWalletPaise: 40000,
    }).expect(200);
    expect(walletOnly.body).toMatchObject({
      mode: 'WALLET', requiresGateway: false, nextAction: 'PAY_WITH_WALLET',
      split: { preference: 'MAX', walletPaise: 40000, gatewayPaise: 0 },
    });
    expect(await TrainingPaymentOrder.countDocuments({ user: full.user._id })).toBe(0);
    expect((await Wallet.findById(full.wallet._id).lean())).toMatchObject({
      balance: 40000, heldBalance: 0,
    });

    // Quote first, then price changes before the order is created.
    const quoted = await quote(token, cartOf()).expect(200);
    expect(quoted.body.totalPaise).toBe(40000);
    await Course.updateOne({ _id: courseA._id }, { $set: { price: 301 } });
    try {
      const changed = await createOrder(token, {
        items: cartOf(),
        expectedAmountPaise: quoted.body.totalPaise,
      }).expect(409);
      expect(changed.body.code).toBe('PRICE_CHANGED');
    } finally {
      await Course.updateOne({ _id: courseA._id }, { $set: { price: 300 } });
    }
    expect(await TrainingPaymentOrder.countDocuments({ user: user._id })).toBe(0);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(0);

    // Price snapshot: changing prices after the order does not change what is
    // captured/charged for that order.
    const orderRes = await createOrder(token, {
      items: cartOf(),
      expectedAmountPaise: 40000,
      expectedGatewayPaise: 14999,
    }).expect(201);
    const order = orderRes.body.order;

    await Course.updateOne({ _id: courseA._id }, { $set: { price: 999 } });
    await Lesson.updateOne({ _id: lessonB1._id }, { $set: { price: 777 } });
    try {
      const paymentId = 'pay_price_snapshot_1';
      registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');
      const verifyRes = await verifyOrder(token, order.id, {
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
      }).expect(200);

      expect(verifyRes.body.purchases).toHaveLength(2);
      const purchases = await Purchase.find({ user: user._id }).lean();
      const coursePurchase = purchases.find((row) => !row.lesson);
      const lessonPurchase = purchases.find((row) => row.lesson);
      expect(coursePurchase).toMatchObject({
        amount: 300, walletPaise: 18751, gatewayPaise: 11249,
      });
      expect(lessonPurchase).toMatchObject({
        amount: 100, walletPaise: 6250, gatewayPaise: 3750,
      });
      const ledger = await TrainingLedgerEntry.find({
        user: user._id, entryType: 'PURCHASE',
      }).lean();
      expect(ledger.reduce((sum, row) => sum + Math.round(row.amount * 100), 0)).toBe(40000);
      const freshWallet = await Wallet.findById(wallet._id).lean();
      expect(freshWallet.balance).toBe(0);
      expect(freshWallet.heldBalance).toBe(0);
    } finally {
      await Course.updateOne({ _id: courseA._id }, { $set: { price: 300 } });
      await Lesson.updateOne({ _id: lessonB1._id }, { $set: { price: 100 } });
    }
  }, 40000);

  test('invalid items are rejected and all-owned carts cost nothing', async () => {
    const { token, user, wallet } = identities.price;

    // The price user already owns both cart targets from the previous test.
    const orderCountBefore = await TrainingPaymentOrder.countDocuments({ user: user._id });
    const allOwned = await createOrder(token, { items: cartOf() }).expect(200);
    expect(allOwned.body.alreadyPurchased).toBe(true);
    expect(allOwned.body.totalPaise).toBe(0);
    expect(allOwned.body.purchases).toHaveLength(2);
    expect(await TrainingPaymentOrder.countDocuments({ user: user._id })).toBe(orderCountBefore);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);

    const free = await createOrder(token, {
      items: [{ type: 'course', id: String(courseFree._id) }],
    }).expect(400);
    expect(free.body.code).toBe('CART_ITEMS_INVALID');
    expect(free.body.details[0].reason).toBe('FREE_COURSE');

    const missing = await createOrder(token, {
      items: [{ type: 'course', id: String(new mongoose.Types.ObjectId()) }],
    }).expect(400);
    expect(missing.body.code).toBe('CART_ITEMS_INVALID');
    expect(missing.body.details[0].reason).toBe('COURSE_NOT_FOUND');
    expect(await TrainingPaymentOrder.countDocuments({ user: user._id })).toBe(orderCountBefore);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
  }, 30000);

  test('a one-item cart works through the same hybrid order flow', async () => {
    const { token, user, wallet } = identities.single;
    const orderRes = await createOrder(token, {
      items: [{ type: 'course', id: String(courseA._id) }],
    }).expect(201);
    expect(orderRes.body.mode).toBe('HYBRID');
    expect(orderRes.body.order.amount).toBe(4999);
    expect(orderRes.body.split).toMatchObject({
      totalPaise: 30000,
      walletPaise: 25001,
      gatewayPaise: 4999,
    });

    const order = orderRes.body.order;
    const paymentId = 'pay_single_course_1';
    registerPayment(paymentId, order.razorpayOrderId, 4999, 'captured');
    const verifyRes = await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);
    expect(verifyRes.body.purchases).toHaveLength(1);
    expect(verifyRes.body.purchases[0]).toMatchObject({
      course: String(courseA._id),
      lesson: null,
      amount: 300,
      paymentSource: 'HYBRID',
      walletPaise: 25001,
      gatewayPaise: 4999,
    });
    expect(await Purchase.countDocuments({ user: user._id })).toBe(1);
    expect(await TrainingLedgerEntry.countDocuments({ user: user._id })).toBe(1);
    const freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(0);
  }, 30000);

  test('cancelling an unpaid order releases only the order hold', async () => {
    const { token, wallet } = identities.held;
    const orderRes = await createOrder(token, {
      items: cartOf(),
      expectedGatewayPaise: 30000,
    }).expect(201);
    expect(orderRes.body.split).toMatchObject({
      walletPaise: 10000, gatewayPaise: 30000,
    });

    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(60000);

    const cancelRes = await cancelOrder(token, orderRes.body.order.id).expect(200);
    expect(cancelRes.body.order.status).toBe('CANCELLED');

    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(10000);
    expect(freshWallet.heldBalance).toBe(50000);
    expect((await TrainingPaymentOrder.findById(orderRes.body.order.id).lean()).status).toBe('CANCELLED');
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['HOLD', 'RELEASE']);

    // A second cancel is a harmless no-op.
    await cancelOrder(token, orderRes.body.order.id).expect(200);
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(10000);
    expect(freshWallet.heldBalance).toBe(50000);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);

    const statusRes = await getOrder(token, orderRes.body.order.id).expect(200);
    expect(statusRes.body.order.status).toBe('CANCELLED');
  }, 30000);

  test('expiry job fails stale RESERVED orders and releases their hold', async () => {
    const { user, wallet } = identities.stale;
    const orderId = new mongoose.Types.ObjectId();
    let holdTxn;
    await withTransaction(async (session) => {
      const held = await holdWallet(wallet._id, 25001, uuidv4(), session, {
        idempotencyKey: `training-order-hold:${orderId}`,
        referenceType: 'TRAINING_ORDER',
        referenceId: String(orderId),
      });
      holdTxn = held.txn;
    });
    await TrainingPaymentOrder.create({
      _id: orderId,
      user: user._id,
      fingerprint: 'stale-reserved-fingerprint',
      items: [{
        type: 'course',
        id: courseA._id,
        course: courseA._id,
        lesson: null,
        title: courseA.title,
        pricePaise: 40000,
        walletPaise: 25001,
        gatewayPaise: 14999,
      }],
      totalPaise: 40000,
      walletPaise: 25001,
      gatewayPaise: 14999,
      mode: 'HYBRID',
      status: 'RESERVED',
      walletId: wallet._id,
      walletHoldTxnId: holdTxn.txnId,
      expiresAt: new Date(Date.now() + 20 * 60 * 1000),
    });
    await TrainingPaymentOrder.collection.updateOne(
      { _id: orderId },
      { $set: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } },
    );

    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(25001);

    const summary = await processTrainingOrderExpiry();
    expect(summary.failed).toBeGreaterThanOrEqual(1);

    const stored = await TrainingPaymentOrder.findById(orderId).lean();
    expect(stored.status).toBe('FAILED');
    expect(stored.failureReason).toBe('ORDER_CREATION_INCOMPLETE');
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(freshWallet.heldBalance).toBe(0);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);

    // Running the job again is a no-op for this order.
    await processTrainingOrderExpiry();
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
    expect(await TrainingPaymentOrder.countDocuments({ _id: orderId })).toBe(1);
  }, 30000);

  test('split-aware admin refunds return the wallet part and refund only the gateway part', async () => {
    const { token, user, wallet } = identities.refund;
    const orderRes = await createOrder(token, { items: cartOf() }).expect(201);
    const order = orderRes.body.order;
    const paymentId = 'pay_refund_split_1';
    registerPayment(paymentId, order.razorpayOrderId, 14999, 'captured');
    await verifyOrder(token, order.id, {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(order.razorpayOrderId, paymentId),
    }).expect(200);

    expect((await Wallet.findById(wallet._id).lean()).balance).toBe(0);
    const purchases = await Purchase.find({ user: user._id }).lean();
    expect(purchases).toHaveLength(2);
    const coursePurchase = purchases.find((row) => !row.lesson);
    const lessonPurchase = purchases.find((row) => row.lesson);
    expect(coursePurchase).toMatchObject({ walletPaise: 18751, gatewayPaise: 11249 });
    expect(lessonPurchase).toMatchObject({ walletPaise: 6250, gatewayPaise: 3750 });

    const refundCallBase = gatewayCalls.createRefund.length;

    // Refund the course purchase: wallet 187.51 back + gateway refund 112.49.
    const courseRefund = await request(app)
      .put(`/api/v1/training/admin/purchases/${coursePurchase._id}/refund`)
      .set(auth(adminToken))
      .send({})
      .expect(200);
    expect(courseRefund.body.status).toBe('refunded');
    expect((await Wallet.findById(wallet._id).lean()).balance).toBe(18751);
    expect(gatewayCalls.createRefund).toHaveLength(refundCallBase + 1);
    expect(gatewayCalls.createRefund[refundCallBase]).toMatchObject({
      paymentId,
      amount: 11249,
    });

    let stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.status).toBe('PAID'); // purchase refund, not an order-level refund
    expect(stored.refunds).toHaveLength(1);
    expect(stored.refunds[0]).toMatchObject({
      scope: 'PURCHASE',
      amountPaise: 11249,
      status: 'REFUNDED',
    });
    expect(String(stored.refunds[0].purchase)).toBe(String(coursePurchase._id));
    expect(stored.refunds[0].razorpayRefundId).toMatch(/^rfnd_fake_/);

    const courseRefundLedger = await TrainingLedgerEntry.find({
      purchase: coursePurchase._id, entryType: 'REFUND',
    }).lean();
    expect(courseRefundLedger).toHaveLength(1);
    expect(courseRefundLedger[0]).toMatchObject({
      source: 'ADMIN',
      amount: 300,
      walletPaise: 18751,
      gatewayPaise: 11249,
    });
    expect(await Transaction.countDocuments({
      walletId: wallet._id, type: 'REFUND',
    })).toBe(1);

    // Repeating the same refund is idempotent: no double credit/refund/ledger.
    await request(app)
      .put(`/api/v1/training/admin/purchases/${coursePurchase._id}/refund`)
      .set(auth(adminToken))
      .send({})
      .expect(200);
    expect((await Wallet.findById(wallet._id).lean()).balance).toBe(18751);
    expect(gatewayCalls.createRefund).toHaveLength(refundCallBase + 1);
    expect(await TrainingLedgerEntry.countDocuments({
      purchase: coursePurchase._id, entryType: 'REFUND',
    })).toBe(1);
    expect(await Transaction.countDocuments({
      walletId: wallet._id, type: 'REFUND',
    })).toBe(1);
    expect((await TrainingPaymentOrder.findById(order.id).lean()).refunds).toHaveLength(1);

    // Refund the lecture purchase: 62.50 wallet + 37.50 gateway.
    await request(app)
      .put(`/api/v1/training/admin/purchases/${lessonPurchase._id}/refund`)
      .set(auth(adminToken))
      .send({})
      .expect(200);
    expect((await Wallet.findById(wallet._id).lean()).balance).toBe(25001);
    expect(gatewayCalls.createRefund).toHaveLength(refundCallBase + 2);
    expect(gatewayCalls.createRefund[refundCallBase + 1]).toMatchObject({
      paymentId,
      amount: 3750,
    });
    stored = await TrainingPaymentOrder.findById(order.id).lean();
    expect(stored.refunds).toHaveLength(2);
    expect(stored.refunds[1]).toMatchObject({
      scope: 'PURCHASE',
      amountPaise: 3750,
      status: 'REFUNDED',
    });
    const lessonRefundLedger = await TrainingLedgerEntry.find({
      purchase: lessonPurchase._id, entryType: 'REFUND',
    }).lean();
    expect(lessonRefundLedger).toHaveLength(1);
    expect(lessonRefundLedger[0]).toMatchObject({
      walletPaise: 6250,
      gatewayPaise: 3750,
    });
    expect(await Transaction.countDocuments({
      walletId: wallet._id, type: 'REFUND',
    })).toBe(2);
  }, 40000);

  test('payment split optimization supports max, custom, zero-wallet and minimum gateway rules', async () => {
    const custom = splitPayment({
      totalPaise: 40000, walletBalancePaise: 25001, requestedWalletPaise: 10000,
    });
    expect(custom).toMatchObject({
      mode: PAYMENT_MODES.HYBRID, walletPaise: 10000, gatewayPaise: 30000,
      preference: 'CUSTOM', adjusted: false, valid: true,
    });
    const fullGateway = splitPayment({
      totalPaise: 40000, walletBalancePaise: 25001, useWallet: false,
    });
    expect(fullGateway).toMatchObject({
      mode: PAYMENT_MODES.RAZORPAY, walletPaise: 0, gatewayPaise: 40000,
      preference: 'GATEWAY', valid: true,
    });
    const adjusted = splitPayment({ totalPaise: 40000, walletBalancePaise: 39950 });
    expect(adjusted).toMatchObject({
      mode: PAYMENT_MODES.HYBRID, walletPaise: 39900, gatewayPaise: 100,
      adjusted: true, adjustReason: 'ADJUSTED_TO_MIN_GATEWAY', valid: true,
    });
    const covers = splitPayment({ totalPaise: 40000, walletBalancePaise: 40000 });
    expect(covers).toMatchObject({
      mode: PAYMENT_MODES.WALLET, walletPaise: 40000, gatewayPaise: 0, valid: true,
    });
    const invalid = splitPayment({ totalPaise: 99, walletBalancePaise: 0 });
    expect(invalid).toMatchObject({ valid: false, adjustReason: 'GATEWAY_BELOW_MINIMUM' });
    const smallWallet = splitPayment({ totalPaise: 99, walletBalancePaise: 99 });
    expect(smallWallet).toMatchObject({
      mode: PAYMENT_MODES.WALLET, walletPaise: 99, gatewayPaise: 0, valid: true,
    });
    const customClampedToMin = splitPayment({
      totalPaise: 40000, walletBalancePaise: 40000, requestedWalletPaise: 39950,
    });
    expect(customClampedToMin).toMatchObject({
      mode: PAYMENT_MODES.HYBRID, preference: 'CUSTOM', requestedWalletPaise: 39950,
      walletPaise: 39900, gatewayPaise: 100, adjusted: true,
      adjustReason: 'ADJUSTED_TO_MIN_GATEWAY', valid: true,
    });
    const customFullWallet = splitPayment({
      totalPaise: 40000, walletBalancePaise: 40000, requestedWalletPaise: 40000,
    });
    expect(customFullWallet).toMatchObject({
      mode: PAYMENT_MODES.WALLET, preference: 'CUSTOM',
      walletPaise: 40000, gatewayPaise: 0, adjusted: false, valid: true,
    });

    const { token, user, wallet } = identities.splitCustom;
    const defaultQuote = await quote(token, cartOf()).expect(200);
    expect(defaultQuote.body.split).toMatchObject({
      preference: 'MAX', walletPaise: 25001, gatewayPaise: 14999, valid: true,
    });
    expect(defaultQuote.body.wallet).toMatchObject({ balance: 25001, maxUsablePaise: 25001 });
    expect(defaultQuote.body.paymentOptions).toMatchObject({
      maxUsablePaise: 25001,
      minGatewayPaise: 100,
      canUseWallet: true,
      canUseCustomWallet: true,
      canPayFullRazorpay: true,
      canPayFullWallet: false,
    });

    const customQuote = await quoteBody(token, { items: cartOf(), walletPaise: 10000 }).expect(200);
    expect(customQuote.body.split).toMatchObject({
      preference: 'CUSTOM', requestedWalletPaise: 10000,
      walletPaise: 10000, gatewayPaise: 30000,
    });
    const gatewayQuote = await quoteBody(token, { items: cartOf(), useWallet: false }).expect(200);
    expect(gatewayQuote.body.split).toMatchObject({
      mode: 'RAZORPAY', preference: 'GATEWAY', walletPaise: 0, gatewayPaise: 40000,
    });
    expect(gatewayQuote.body.paymentOptions.canPayFullRazorpay).toBe(true);
    // walletPaise: 0 means the same as useWallet: false.
    const zeroWalletQuote = await quoteBody(token, {
      items: cartOf(), walletPaise: 0, useWallet: true,
    }).expect(200);
    expect(zeroWalletQuote.body.split).toMatchObject({
      mode: 'RAZORPAY', preference: 'GATEWAY', walletPaise: 0, gatewayPaise: 40000,
    });

    for (const body of [
      { items: cartOf(), useWallet: 'false' },
      { items: cartOf(), walletPaise: -1 },
      { items: cartOf(), walletPaise: 10.5 },
      { items: cartOf(), walletPaise: 'abc' },
      { items: cartOf(), useWallet: false, walletPaise: 100 },
      { items: cartOf(), walletPaise: 40001 },
    ]) {
      const bad = await quoteBody(token, body).expect(400);
      expect(bad.body.code).toBe('INVALID_WALLET_AMOUNT');
    }

    const orderRes = await createOrder(token, {
      items: cartOf(),
      walletPaise: 10000,
      expectedAmountPaise: 40000,
      expectedWalletPaise: 10000,
      expectedGatewayPaise: 30000,
      idempotencyKey: 'custom-split-order-1',
    }).expect(201);
    expect(orderRes.body.split).toMatchObject({
      preference: 'CUSTOM',
      requestedWalletPaise: 10000,
      walletPaise: 10000,
      gatewayPaise: 30000,
    });
    expect(orderRes.body.order.amount).toBe(30000);
    expect(gatewayCalls.createOrder[gatewayCalls.createOrder.length - 1]).toMatchObject({ amount: 30000 });
    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(15001);
    expect(freshWallet.heldBalance).toBe(10000);
    const stored = await TrainingPaymentOrder.findById(orderRes.body.order.id).lean();
    expect(stored).toMatchObject({
      walletPreference: 'CUSTOM',
      requestedWalletPaise: 10000,
      walletPaise: 10000,
      gatewayPaise: 30000,
    });

    // Stale or invalid selections are rejected without moving money.
    const staleSplit = await createOrder(token, {
      items: cartOf(), walletPaise: 0, expectedWalletPaise: 10000,
    }).expect(409);
    expect(staleSplit.body.code).toBe('SPLIT_CHANGED');
    const overBalance = await createOrder(token, {
      items: cartOf(), walletPaise: 25001,
    }).expect(409);
    expect(overBalance.body.code).toBe('SPLIT_CHANGED');
    const overTotal = await createOrder(token, {
      items: cartOf(), walletPaise: 40001,
    }).expect(400);
    expect(overTotal.body.code).toBe('INVALID_WALLET_AMOUNT');
    expect(await TrainingPaymentOrder.countDocuments({ user: user._id })).toBe(1);

    const paymentId = 'pay_custom_split_ok_1';
    registerPayment(paymentId, orderRes.body.order.razorpayOrderId, 30000, 'captured');
    const verifyRes = await verifyOrder(token, orderRes.body.order.id, {
      razorpayOrderId: orderRes.body.order.razorpayOrderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signPayment(orderRes.body.order.razorpayOrderId, paymentId),
    }).expect(200);
    expect(verifyRes.body.purchases).toHaveLength(2);
    const ledger = await TrainingLedgerEntry.find({
      user: user._id, entryType: 'PURCHASE',
    }).lean();
    expect(ledger).toHaveLength(2);
    expect(ledger.reduce((sum, row) => sum + row.walletPaise, 0)).toBe(10000);
    expect(ledger.reduce((sum, row) => sum + row.gatewayPaise, 0)).toBe(30000);
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(15001);
    expect(freshWallet.heldBalance).toBe(0);

    // Full Razorpay selection ignores wallet balance and leaves it untouched.
    const gw = identities.splitGateway;
    const gwOrderRes = await createOrder(gw.token, { items: cartOf(), useWallet: false }).expect(201);
    expect(gwOrderRes.body.mode).toBe('RAZORPAY');
    expect(gwOrderRes.body.split).toMatchObject({
      preference: 'GATEWAY', walletPaise: 0, gatewayPaise: 40000,
    });
    expect(gwOrderRes.body.wallet).toMatchObject({ balance: 25001, heldBalance: 0 });
    expect(await Transaction.countDocuments({ walletId: gw.wallet._id })).toBe(0);
    const gwPaymentId = 'pay_gateway_selected_ok_1';
    registerPayment(gwPaymentId, gwOrderRes.body.order.razorpayOrderId, 40000, 'captured');
    const gwVerify = await verifyOrder(gw.token, gwOrderRes.body.order.id, {
      razorpayOrderId: gwOrderRes.body.order.razorpayOrderId,
      razorpayPaymentId: gwPaymentId,
      razorpaySignature: signPayment(gwOrderRes.body.order.razorpayOrderId, gwPaymentId),
    }).expect(200);
    expect(gwVerify.body.purchases).toHaveLength(2);
    for (const row of gwVerify.body.purchases) {
      expect(row.paymentSource).toBe('RAZORPAY');
      expect(row.walletPaise).toBe(0);
      expect(row.gatewayPaise).toBe(Math.round(row.amount * 100));
    }
    freshWallet = await Wallet.findById(gw.wallet._id).lean();
    expect(freshWallet.balance).toBe(25001);
    expect(freshWallet.heldBalance).toBe(0);

    // ₹1 gateway minimum: balance 39950 -> wallet 39900 + online 100.
    const adj = identities.splitAdjust;
    const adjQuote = await quote(adj.token, cartOf()).expect(200);
    expect(adjQuote.body.split).toMatchObject({
      walletPaise: 39900,
      gatewayPaise: 100,
      adjusted: true,
      adjustReason: 'ADJUSTED_TO_MIN_GATEWAY',
      valid: true,
      mode: 'HYBRID',
    });
    const adjOrder = await createOrder(adj.token, {
      items: cartOf(),
      expectedWalletPaise: 39900,
      expectedGatewayPaise: 100,
    }).expect(201);
    expect(adjOrder.body.order.amount).toBe(100);
    expect(adjOrder.body.split).toMatchObject({ walletPaise: 39900, gatewayPaise: 100 });
    freshWallet = await Wallet.findById(adj.wallet._id).lean();
    expect(freshWallet.balance).toBe(50);
    expect(freshWallet.heldBalance).toBe(39900);

    // Custom wallet that covers the full total goes through wallet-only mode.
    const full = identities.staleWalletFull;
    const fullQuote = await quoteBody(full.token, {
      items: cartOf(), walletPaise: 40000,
    }).expect(200);
    expect(fullQuote.body.split).toMatchObject({
      mode: 'WALLET', preference: 'CUSTOM', requestedWalletPaise: 40000,
      walletPaise: 40000, gatewayPaise: 0, valid: true,
    });
    const fullOrder = await createOrder(full.token, {
      items: cartOf(),
      walletPaise: 40000,
      expectedAmountPaise: 40000,
      expectedWalletPaise: 40000,
      expectedGatewayPaise: 0,
    }).expect(200);
    expect(fullOrder.body).toMatchObject({
      mode: 'WALLET',
      requiresGateway: false,
      nextAction: 'PAY_WITH_WALLET',
      split: { preference: 'CUSTOM', requestedWalletPaise: 40000, walletPaise: 40000, gatewayPaise: 0 },
    });
    expect(await TrainingPaymentOrder.countDocuments({ user: full.user._id })).toBe(0);
    expect((await Wallet.findById(full.wallet._id).lean())).toMatchObject({
      balance: 40000, heldBalance: 0,
    });
  }, 60000);

  test('a failed order that still carries a clientKey is cleaned up before a fresh order', async () => {
    const { token, wallet } = identities.legacyKey;
    const legacyId = new mongoose.Types.ObjectId();
    let holdTxn;
    await withTransaction(async (session) => {
      const held = await holdWallet(wallet._id, 25001, uuidv4(), session, {
        idempotencyKey: `training-order-hold:${legacyId}`,
        referenceType: 'TRAINING_ORDER',
        referenceId: String(legacyId),
      });
      holdTxn = held.txn;
    });
    await TrainingPaymentOrder.create({
      _id: legacyId,
      user: identities.legacyKey.user._id,
      clientKey: 'legacy-retry-key-1',
      fingerprint: 'legacy-retry-fingerprint',
      items: [{
        type: 'course',
        id: courseA._id,
        course: courseA._id,
        lesson: null,
        title: courseA.title,
        pricePaise: 40000,
        walletPaise: 25001,
        gatewayPaise: 14999,
      }],
      totalPaise: 40000,
      walletPaise: 25001,
      gatewayPaise: 14999,
      mode: 'HYBRID',
      status: 'FAILED',
      walletId: wallet._id,
      walletHoldTxnId: holdTxn.txnId,
      failureReason: 'PAYMENT_FAILED',
      expiresAt: new Date(Date.now() + 20 * 60 * 1000),
    });
    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet).toMatchObject({ balance: 0, heldBalance: 25001 });

    const res = await createOrder(token, {
      items: cartOf(),
      idempotencyKey: 'legacy-retry-key-1',
    }).expect(201);
    expect(res.body.order.id).not.toBe(String(legacyId));
    expect(res.body.order.status).toBe('CREATED');
    const legacy = await TrainingPaymentOrder.findById(legacyId).lean();
    expect(legacy.clientKey).toBeUndefined();
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.balance).toBe(0);
    expect(freshWallet.heldBalance).toBe(25001);
    const txns = await Transaction.find({ walletId: wallet._id }).lean();
    expect(txns.map((txn) => txn.type).sort()).toEqual(['HOLD', 'HOLD', 'RELEASE']);
  }, 40000);

  test('repairStuckTrainingHolds releases legacy failed holds only when applied', async () => {
    const { user, wallet } = identities.repairLegacy;
    const orderId = new mongoose.Types.ObjectId();
    let holdTxn;
    await withTransaction(async (session) => {
      const held = await holdWallet(wallet._id, 25001, uuidv4(), session, {
        idempotencyKey: `training-order-hold:${orderId}`,
        referenceType: 'TRAINING_ORDER',
        referenceId: String(orderId),
      });
      holdTxn = held.txn;
    });
    await TrainingPaymentOrder.create({
      _id: orderId,
      user: user._id,
      clientKey: 'legacy-failed-key-1',
      fingerprint: 'legacy-failed-fingerprint',
      items: [{
        type: 'course',
        id: courseA._id,
        course: courseA._id,
        lesson: null,
        title: courseA.title,
        pricePaise: 40000,
        walletPaise: 25001,
        gatewayPaise: 14999,
      }],
      totalPaise: 40000,
      walletPaise: 25001,
      gatewayPaise: 14999,
      mode: 'HYBRID',
      status: 'CREATED',
      walletId: wallet._id,
      walletHoldTxnId: holdTxn.txnId,
      lastFailedPaymentId: 'pay_legacy_failed_1',
      failureReason: 'Card declined',
      expiresAt: new Date(Date.now() + 20 * 60 * 1000),
    });
    let freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet).toMatchObject({ balance: 0, heldBalance: 25001 });

    const dry = await repairStuckTrainingHolds();
    expect(dry).toMatchObject({ dryRun: true, released: 0 });
    expect(dry.eligible).toBeGreaterThanOrEqual(1);
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet.heldBalance).toBe(25001);

    const applied = await repairStuckTrainingHolds({ apply: true });
    expect(applied.released).toBeGreaterThanOrEqual(1);
    const stored = await TrainingPaymentOrder.findById(orderId).lean();
    expect(stored.status).toBe('FAILED');
    expect(stored.clientKey).toBeUndefined();
    freshWallet = await Wallet.findById(wallet._id).lean();
    expect(freshWallet).toMatchObject({ balance: 25001, heldBalance: 0 });

    const again = await repairStuckTrainingHolds({ apply: true });
    expect(again.released).toBe(0);
    expect(await Transaction.countDocuments({ walletId: wallet._id })).toBe(2);
  }, 60000);

  test('orders without a clientKey never collide, and unsetting the key is safe', async () => {
    const { user } = identities.stale;
    const makeOrder = (extra = {}) => TrainingPaymentOrder.create({
      user: user._id,
      fingerprint: 'clientkey-index-test',
      items: [],
      totalPaise: 14999,
      walletPaise: 0,
      gatewayPaise: 14999,
      mode: 'RAZORPAY',
      status: 'CREATED',
      expiresAt: new Date(Date.now() + 60 * 1000),
      ...extra,
    });

    const keylessA = await makeOrder();
    const keylessB = await makeOrder();
    expect(keylessA._id).not.toEqual(keylessB._id);

    const keyedA = await makeOrder({ clientKey: 'client-key-a' });
    const keyedB = await makeOrder({ clientKey: 'client-key-b' });
    await expect(makeOrder({ clientKey: 'client-key-a' })).rejects.toMatchObject({ code: 11000 });

    // Clearing the key on expiry must not collide with the other keyless rows.
    await TrainingPaymentOrder.collection.updateOne(
      { _id: keyedA._id },
      { $unset: { clientKey: 1 } },
    );
    expect((await TrainingPaymentOrder.findById(keyedA._id).lean()).clientKey).toBeUndefined();
    expect((await TrainingPaymentOrder.findById(keyedB._id).lean()).clientKey).toBe('client-key-b');
  });
});
