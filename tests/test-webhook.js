import { PaymentOrder, Transaction, Wallet, User } from '../src/models/index.js';
import { connectDB, disconnectDB, getSession } from '../src/Config/db.js';
import { handleWebhook } from '../src/modules/payment/service.js';
import { razorpay } from '../src/Config/razorpay.js';
import { v4 as uuidv4 } from 'uuid';

async function testWebhook() {
  await connectDB();
  
  // Create test user and wallet
  const user = await User.create({
    name: 'Webhook Test User',
    email: 'webhook-test@example.com',
    phone: '+919876543210',
    whatsappOptIn: true,
  });
  
  const wallet = await Wallet.create({
    userId: user._id,
    balance: 0,
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });
  
  console.log('Initial wallet balance:', wallet.balance);
  
  // Create payment order
  const paymentOrder = await PaymentOrder.create({
    userId: user._id,
    walletId: wallet._id,
    razorpayOrderId: 'order_test_123',
    razorpayPaymentId: 'pay_test_123',
    amount: 10000, // 100 INR in paise
    status: 'CREATED',
    referenceType: 'PAYMENT_ORDER',
    referenceId: 'ref_123',
    rawWebhook: null,
  });
  
  console.log('Payment order created:', paymentOrder._id);
  
  // Simulate webhook payload for payment.captured
  const webhookPayload = {
    event_id: 'evt_test_123',
    type: 'payment.captured',
    payload: JSON.stringify({
      payment_id: 'pay_test_123',
      order_id: 'order_test_123',
      amount: 10000,
      currency: 'INR',
    }),
    event_type: 'payment.captured',
  };
  
  // Create mock request
  const mockReq = {
    body: webhookPayload,
    rawBody: JSON.stringify(webhookPayload),
    user: { id: user._id },
  };
  
  const mockRes = {
    status: function(code) {
      this.statusCode = code;
      return this;
    },
    json: function(data) {
      this.body = data;
      return this;
    },
  };
  
  // Handle webhook
  await handleWebhook(mockReq, mockRes);
  
  console.log('Webhook response:', mockRes.body);
  
  // Check wallet balance after webhook
  const updatedWallet = await Wallet.findById(wallet._id);
  console.log('Wallet balance after webhook:', updatedWallet.balance);
  
  // Check transaction was created
  const transactions = await Transaction.find({ walletId: wallet._id });
  console.log('Transactions created:', transactions.length);
  transactions.forEach(t => {
    console.log(`  - ${t.type}: ${t.amount} (${t.status})`);
  });
  
  await disconnectDB();
}

async function testDuplicateWebhook() {
  await connectDB();
  
  // Create test user and wallet
  const user = await User.create({
    name: 'Duplicate Webhook Test User',
    email: 'duplicate-webhook-test@example.com',
    phone: '+919876543210',
    whatsappOptIn: true,
  });
  
  const wallet = await Wallet.create({
    userId: user._id,
    balance: 0,
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });
  
  console.log('\n=== Duplicate Webhook Test ===');
  console.log('Initial wallet balance:', wallet.balance);
  
  // Create payment order
  const paymentOrder = await PaymentOrder.create({
    userId: user._id,
    walletId: wallet._id,
    razorpayOrderId: 'order_test_456',
    razorpayPaymentId: 'pay_test_456',
    amount: 10000,
    status: 'CREATED',
    referenceType: 'PAYMENT_ORDER',
    referenceId: 'ref_456',
    rawWebhook: null,
  });
  
  // Simulate webhook payload
  const webhookPayload = {
    event_id: 'evt_test_456',
    type: 'payment.captured',
    payload: JSON.stringify({
      payment_id: 'pay_test_456',
      order_id: 'order_test_456',
      amount: 10000,
      currency: 'INR',
    }),
    event_type: 'payment.captured',
  };
  
  const mockReq = {
    body: webhookPayload,
    rawBody: JSON.stringify(webhookPayload),
    user: { id: user._id },
  };
  
  const mockRes = {
    status: function(code) { this.statusCode = code; return this; },
    json: function(data) { this.body = data; return this; },
  };
  
  // First webhook call
  await handleWebhook(mockReq, mockRes);
  console.log('First webhook response:', mockRes.body);
  
  // Second webhook call (duplicate)
  const mockRes2 = {
    status: function(code) { this.statusCode = code; return this; },
    json: function(data) { this.body = data; return this; },
  };
  
  await handleWebhook(mockReq, mockRes2);
  console.log('Second webhook response:', mockRes2.body);
  
  // Check wallet balance - should only be credited once
  const updatedWallet = await Wallet.findById(wallet._id);
  console.log('Wallet balance after duplicate webhook:', updatedWallet.balance);
  
  // Check transaction count
  const transactions = await Transaction.find({ walletId: wallet._id });
  console.log('Total transactions:', transactions.length);
  
  await disconnectDB();
}

async function runAllWebhookTests() {
  console.log('=== Webhook Test ===');
  await testWebhook();
  
  console.log('\n=== Duplicate Webhook Test ===');
  await testDuplicateWebhook();
  
  console.log('\nAll webhook tests completed!');
}

runAllWebhookTests().catch(console.error);