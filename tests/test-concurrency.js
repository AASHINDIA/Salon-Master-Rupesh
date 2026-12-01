import { User, Wallet, Transaction } from '../src/models/index.js';
import { connectDB, disconnectDB, getSession } from '../src/config/db.js';
import { debitWallet, creditWallet } from '../src/modules/wallet/service.js';
import { v4 as uuidv4 } from 'uuid';

async function testConcurrency() {
  await connectDB();
  
  const user = await User.create({
    name: 'Concurrency Test User',
    email: 'concurrency-test@example.com',
    phone: '+919876543210',
    whatsappOptIn: true,
  });
  
  const wallet = await Wallet.create({
    userId: user._id,
    balance: 100000, // 1000 INR
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });
  
  console.log('Initial balance:', wallet.balance);
  
  // Test concurrent debits - should only allow one
  const concurrentDebits = 10;
  const promises = [];
  
  for (let i = 0; i < concurrentDebits; i++) {
    promises.push(
      (async () => {
        const session = await getSession();
        session.startTransaction();
        
        try {
          const result = await debitWallet(wallet._id, 20000, uuidv4(), session, {
            idempotencyKey: `test-${i}`,
            referenceType: 'TEST',
          });
          await session.commitTransaction();
          return { success: true, balance: result.wallet.balance };
        } catch (error) {
          await session.abortTransaction();
          return { success: false, error: error.message };
        } finally {
          await session.endSession();
        }
      })()
    );
  }
  
  const results = await Promise.all(promises);
  
  const successCount = results.filter(r => r.success).length;
  const failureCount = results.filter(r => !r.success).length;
  
  console.log(`Success: ${successCount}, Failures: ${failureCount}`);
  
  // Check final balance
  const finalWallet = await Wallet.findById(wallet._id);
  console.log('Final balance:', finalWallet.balance);
  
  // Expected: only 5 debits of 20000 should succeed (100000 / 20000 = 5)
  const expectedBalance = 100000 - (successCount * 20000);
  console.log('Expected balance:', expectedBalance);
  
  await disconnectDB();
}

async function testIdempotency() {
  await connectDB();
  
  const user = await User.create({
    name: 'Idempotency Test User',
    email: 'idempotency-test@example.com',
    phone: '+919876543210',
    whatsappOptIn: true,
  });
  
  const wallet = await Wallet.create({
    userId: user._id,
    balance: 100000,
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });
  
  const idempotencyKey = 'idempotent-test-123';
  
  // First request
  const session1 = await getSession();
  session1.startTransaction();
  
  try {
    const result1 = await debitWallet(wallet._id, 10000, uuidv4(), session1, {
      idempotencyKey,
      referenceType: 'TEST',
    });
    await session1.commitTransaction();
    console.log('First request: success, balance:', result1.wallet.balance);
  } catch (error) {
    await session1.abortTransaction();
    console.log('First request failed:', error.message);
  } finally {
    await session1.endSession();
  }
  
  // Second request with same idempotency key - should be idempotent
  const session2 = await getSession();
  session2.startTransaction();
  
  try {
    const result2 = await debitWallet(wallet._id, 10000, uuidv4(), session2, {
      idempotencyKey,
      referenceType: 'TEST',
    });
    await session2.commitTransaction();
    console.log('Second request: success, balance:', result2.wallet.balance);
  } catch (error) {
    await session2.abortTransaction();
    console.log('Second request failed:', error.message);
  } finally {
    await session2.endSession();
  }
  
  // Check final balance - should only be debited once
  const finalWallet = await Wallet.findById(wallet._id);
  console.log('Final balance:', finalWallet.balance);
  
  await disconnectDB();
}

async function runAllTests() {
  console.log('=== Concurrency Test ===');
  await testConcurrency();
  
  console.log('\n=== Idempotency Test ===');
  await testIdempotency();
  
  console.log('\nAll tests completed!');
}

runAllTests().catch(console.error);