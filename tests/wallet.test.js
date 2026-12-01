import { User, Wallet, Transaction, LedgerEntry } from '../src/models/index.js';
import { creditWallet, debitWallet, transferBetweenWallets, holdWallet, releaseHold, captureHold } from '../src/modules/wallet/service.js';
import { getSession } from '../src/config/db.js';
import { v4 as uuidv4 } from 'uuid';

describe('Wallet Service', () => {
  let user, wallet;

  beforeEach(async () => {
    user = await User.create({
      name: 'Test User',
      email: `test-${uuidv4()}@example.com`,
      phone: '+919876543210',
      whatsappOptIn: true,
    });

    wallet = await Wallet.create({
      userId: user._id,
      balance: 100000, // 1000 INR
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });
  });

  test('should credit wallet', async () => {
    const session = await getSession();
    session.startTransaction();

    try {
      const result = await creditWallet(wallet._id, 50000, uuidv4(), session, {
        idempotencyKey: 'test-credit',
        referenceType: 'MANUAL',
      });

      await session.commitTransaction();

      expect(result.wallet.balance).toBe(150000);
      expect(result.txn.type).toBe('CREDIT');
      expect(result.txn.amount).toBe(50000);
      expect(result.txn.status).toBe('SUCCESS');
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  });

  test('should debit wallet', async () => {
    const session = await getSession();
    session.startTransaction();

    try {
      const result = await debitWallet(wallet._id, 30000, uuidv4(), session, {
        idempotencyKey: 'test-debit',
        referenceType: 'MANUAL',
      });

      await session.commitTransaction();

      expect(result.wallet.balance).toBe(70000);
      expect(result.txn.type).toBe('DEBIT');
      expect(result.txn.amount).toBe(30000);
      expect(result.txn.status).toBe('SUCCESS');
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  });

  test('should fail debit with insufficient funds', async () => {
    const session = await getSession();
    session.startTransaction();

    try {
      await debitWallet(wallet._id, 200000, uuidv4(), session, {
        idempotencyKey: 'test-insufficient',
        referenceType: 'MANUAL',
      });

      await session.commitTransaction();
      throw new Error('Should have thrown');
    } catch (error) {
      await session.abortTransaction();
      expect(error.message).toContain('Insufficient');
    } finally {
      await session.endSession();
    }
  });

  test('should transfer between wallets', async () => {
    const user2 = await User.create({
      name: 'Test User 2',
      email: `test2-${uuidv4()}@example.com`,
      phone: '+919876543211',
      whatsappOptIn: true,
    });

    const wallet2 = await Wallet.create({
      userId: user2._id,
      balance: 0,
      heldBalance: 0,
      currency: 'INR',
      status: 'ACTIVE',
    });

    const session = await getSession();
    session.startTransaction();

    try {
      const result = await transferBetweenWallets(
        wallet._id,
        wallet2._id,
        25000,
        uuidv4(),
        session,
        { idempotencyKey: 'test-transfer' }
      );

      await session.commitTransaction();

      expect(result.fromWallet.balance).toBe(75000);
      expect(result.toWallet.balance).toBe(25000);
      expect(result.debitTxn.type).toBe('DEBIT');
      expect(result.creditTxn.type).toBe('CREDIT');
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  });

  test('should hold amount in wallet', async () => {
    const session = await getSession();
    session.startTransaction();

    try {
      const result = await holdWallet(wallet._id, 20000, uuidv4(), session, {
        idempotencyKey: 'test-hold',
        referenceType: 'MANUAL',
      });

      await session.commitTransaction();

      expect(result.wallet.balance).toBe(80000);
      expect(result.wallet.heldBalance).toBe(20000);
      expect(result.txn.type).toBe('HOLD');
      expect(result.txn.amount).toBe(20000);
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  });

  test('should release hold', async () => {
    // First hold some amount
    const session1 = await getSession();
    session1.startTransaction();

    try {
      const holdResult = await holdWallet(wallet._id, 15000, uuidv4(), session1, {
        idempotencyKey: 'test-hold-release',
        referenceType: 'MANUAL',
      });

      await session1.commitTransaction();

      // Now release the hold
      const session2 = await getSession();
      session2.startTransaction();

      try {
        const releaseResult = await releaseHold(wallet._id, 15000, holdResult.txn._id, session2, {
          idempotencyKey: 'test-release',
          referenceType: 'HOLD',
        });

        await session2.commitTransaction();

        expect(releaseResult.wallet.balance).toBe(100000);
        expect(releaseResult.wallet.heldBalance).toBe(0);
        expect(releaseResult.txn.type).toBe('RELEASE');
      } catch (error) {
        await session2.abortTransaction();
        throw error;
      } finally {
        await session2.endSession();
      }
    } catch (error) {
      await session1.abortTransaction();
      throw error;
    } finally {
      await session1.endSession();
    }
  });

  test('should capture hold', async () => {
    // First hold some amount
    const session1 = await getSession();
    session1.startTransaction();

    let holdResult;
    try {
      holdResult = await holdWallet(wallet._id, 25000, uuidv4(), session1, {
        idempotencyKey: 'test-hold-capture',
        referenceType: 'MANUAL',
      });

      await session1.commitTransaction();
    } catch (error) {
      await session1.abortTransaction();
      await session1.endSession();
      throw error;
    }
    await session1.endSession();

    // Now capture the hold
    const session2 = await getSession();
    session2.startTransaction();

    try {
      const captureResult = await captureHold(wallet._id, holdResult.txn._id, 25000, session2, {
        idempotencyKey: 'test-capture',
      });

      await session2.commitTransaction();

      expect(captureResult.wallet.balance).toBe(75000); // 100000 - 25000
      expect(captureResult.wallet.heldBalance).toBe(0);
      expect(captureResult.captureTxn.type).toBe('CAPTURE');
      expect(captureResult.captureTxn.amount).toBe(25000);
    } catch (error) {
      await session2.abortTransaction();
      throw error;
    } finally {
      await session2.endSession();
    }
  });
});