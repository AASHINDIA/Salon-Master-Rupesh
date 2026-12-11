import request from 'supertest';
import { User, Wallet, Transaction } from '../src/models/index.js';
import MainUser from '../src/Modal/Users/User.js';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import { config } from '../src/Config/index.js';

let app;
let testUser;
let testWallet;
let authToken;
let adminToken;
let adminUser;

beforeAll(async () => {
  // Import app - DB is already connected via test setup
  const { default: appModule } = await import('../src/app.js');
  app = appModule;
  
  // Create test user
  testUser = await User.create({
    name: 'Integration Test User',
    email: `integration-${uuidv4()}@example.com`,
    phone: '+919876543210',
    whatsappOptIn: true,
  });
  
  testWallet = await Wallet.create({
    userId: testUser._id,
    balance: 100000,
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });
  
  // Generate JWT tokens
  authToken = jwt.sign(
    { id: testUser._id.toString(), role: 'USER' },
    config.jwt.secret,
    { expiresIn: '1h' }
  );
  
  adminUser = await MainUser.create({
    name: 'Admin User',
    email: `admin-${uuidv4()}@example.com`,
    whatsapp_number: '+919876543211',
    whatsappOptIn: false,
    domain_type: 'admin',
    imported: true,
  });
  
  adminToken = jwt.sign(
    { id: adminUser._id.toString(), role: 'ADMIN' },
    config.jwt.secret,
    { expiresIn: '1h' }
  );
}, 60000);

afterAll(async () => {
  // Clean up test data
  try {
    await User.deleteMany({ email: /^integration-/ });
    if (adminUser?._id) await MainUser.deleteOne({ _id: adminUser._id });
    await User.deleteMany({ email: /^admin-/ });
    await Wallet.deleteMany({ userId: testUser._id });
  } catch (e) {
    // DB might already be disconnected
  }
});

describe('Wallet API Integration Tests', () => {
  const authHeader = () => ({ Authorization: `Bearer ${authToken}` });
  
  test('GET /api/v1/wallet - should get wallet balance', async () => {
    const response = await request(app)
      .get('/api/v1/wallet')
      .set(authHeader())
      .expect(200);
    
    expect(response.body.success).toBe(true);
    expect(response.body.data.balance).toBe(100000);
  }, 10000);
  
  test('GET /api/v1/wallet/transactions - should get transaction history', async () => {
    const response = await request(app)
      .get('/api/v1/wallet/transactions')
      .set(authHeader())
      .expect(200);
    
    expect(response.body.success).toBe(true);
    expect(Array.isArray(response.body.data)).toBe(true);
  }, 10000);
});

describe('Transaction API Integration Tests', () => {
  const authHeader = () => ({ Authorization: `Bearer ${authToken}` });
  
  test('GET /api/v1/transactions - should get transaction history', async () => {
    const response = await request(app)
      .get('/api/v1/transactions')
      .set(authHeader())
      .expect(200);
    
    expect(response.body.success).toBe(true);
    expect(Array.isArray(response.body.data)).toBe(true);
  }, 10000);
});

describe('Admin API Integration Tests', () => {
  const adminHeader = () => ({ Authorization: `Bearer ${adminToken}` });
  
  test('GET /api/v1/admin/transactions - should get all transactions', async () => {
    const response = await request(app)
      .get('/api/v1/admin/transactions')
      .set(adminHeader())
      .expect(200);
    
    expect(response.body.success).toBe(true);
    expect(Array.isArray(response.body.data)).toBe(true);
  }, 10000);
});

describe('Wallet API hardening', () => {
  let walletUser;
  let wallet;
  let token;
  let adminToken;

  beforeAll(async () => {
    walletUser = await User.create({
      name: 'Hardening Test User',
      email: `hardening-${uuidv4()}@example.com`,
      phone: '+919876500111',
      whatsappOptIn: true,
    });

    wallet = await Wallet.create({
      userId: walletUser._id,
      balance: 50000,
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });

    token = jwt.sign(
      { id: walletUser._id.toString(), email: walletUser.email, role: 'USER' },
      config.jwt.secret,
      { expiresIn: '1h' }
    );

    adminToken = jwt.sign(
      { id: walletUser._id.toString(), email: walletUser.email, role: 'superadmin' },
      config.jwt.secret,
      { expiresIn: '1h' }
    );
  });

  afterAll(async () => {
    if (wallet?._id) {
      await Transaction.deleteMany({ walletId: wallet._id });
      await Wallet.deleteOne({ _id: wallet._id });
    }
    if (walletUser?._id) await User.deleteOne({ _id: walletUser._id });
  });

  const authHeader = () => ({ Authorization: `Bearer ${token}` });
  const adminHeader = () => ({ Authorization: `Bearer ${adminToken}` });

  test('rejects a self-credit from a normal user', async () => {
    const response = await request(app)
      .post('/api/v1/wallet/credit')
      .set(authHeader())
      .send({ amount: 1000, idempotencyKey: 'hardening-credit-denied' })
      .expect(403);

    expect(response.body.success).toBe(false);
  }, 20000);

  test('replays a credit with the same idempotency key without double-crediting', async () => {
    const first = await request(app)
      .post('/api/v1/wallet/credit')
      .set(adminHeader())
      .send({ amount: 1000, idempotencyKey: 'hardening-credit-1' })
      .expect(200);

    expect(first.body.success).toBe(true);
    expect(first.body.data.wallet.balance).toBe(51000);

    const replay = await request(app)
      .post('/api/v1/wallet/credit')
      .set(adminHeader())
      .send({ amount: 1000, idempotencyKey: 'hardening-credit-1' })
      .expect(200);

    expect(replay.body.data.idempotentReplay).toBe(true);

    const refreshed = await Wallet.findById(wallet._id);
    expect(refreshed.balance).toBe(51000);
  }, 20000);

  test('returns 422 when debiting more than the balance', async () => {
    const response = await request(app)
      .post('/api/v1/wallet/debit')
      .set(authHeader())
      .send({ amount: 60000, idempotencyKey: 'hardening-overdraw' })
      .expect(422);

    expect(response.body.success).toBe(false);
  }, 20000);

  test('releases a hold by public txnId (UUID) and rejects a second release', async () => {
    const hold = await request(app)
      .post('/api/v1/wallet/hold')
      .set(authHeader())
      .send({ amount: 2000, idempotencyKey: 'hardening-hold-1' })
      .expect(200);

    const holdTxnId = hold.body.data.txn.txnId;
    expect(holdTxnId).toBeTruthy();

    await request(app)
      .post(`/api/v1/wallet/hold/${holdTxnId}/release`)
      .set(authHeader())
      .send({ amount: 2000, idempotencyKey: 'hardening-release-1' })
      .expect(200);

    const second = await request(app)
      .post(`/api/v1/wallet/hold/${holdTxnId}/release`)
      .set(authHeader())
      .send({ amount: 2000, idempotencyKey: 'hardening-release-2' })
      .expect(422);

    expect(second.body.success).toBe(false);
  }, 20000);

  test('rejects an invalid transfer target with 400', async () => {
    const response = await request(app)
      .post('/api/v1/wallet/transfer')
      .set(authHeader())
      .send({ amount: 100, toWalletId: 'not-an-object-id', idempotencyKey: 'hardening-transfer-1' })
      .expect(400);

    expect(response.body.success).toBe(false);
  }, 20000);

  test('supports idempotent replay on the legacy transaction endpoint', async () => {
    const payload = {
      type: 'CREDIT',
      amount: 500,
      idempotencyKey: 'hardening-legacy-1',
      referenceType: 'MANUAL',
    };

    const first = await request(app)
      .post('/api/v1/transactions')
      .set(authHeader())
      .send(payload)
      .expect(200);

    expect(first.body.success).toBe(true);

    const replay = await request(app)
      .post('/api/v1/transactions')
      .set(authHeader())
      .send(payload)
      .expect(200);

    expect(replay.body.data.idempotentReplay).toBe(true);
  }, 20000);
});

describe('Health Check', () => {
  test('GET /healthz - should return ok', async () => {
    const response = await request(app)
      .get('/healthz')
      .expect(200);
    
    expect(response.body.success).toBe(true);
    expect(response.body.status).toBe('ok');
  }, 5000);
});

describe('Rate Limiting', () => {
  const authHeader = () => ({ Authorization: `Bearer ${authToken}` });
  
  test('should enforce rate limits on wallet endpoint', async () => {
    // Make 150 requests quickly (limit is 100 per minute)
    const promises = Array(150).fill().map(() => 
      request(app)
        .get('/api/v1/wallet')
        .set(authHeader())
    );
    
    const responses = await Promise.all(promises);
    
    // At least one should be rate limited (429)
    const rateLimited = responses.some(r => r.status === 429);
    expect(rateLimited).toBe(true);
  }, 20000);
});