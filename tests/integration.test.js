import request from 'supertest';
import { User, Wallet } from '../src/models/index.js';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import { config } from '../src/config/index.js';

let app;
let testUser;
let testWallet;
let authToken;
let adminToken;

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
  
  const adminUser = await User.create({
    name: 'Admin User',
    email: `admin-${uuidv4()}@example.com`,
    phone: '+919876543211',
    whatsappOptIn: false,
    role: 'ADMIN',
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