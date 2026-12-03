import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Wallet, Transaction, PaymentOrder } from '../src/models/index.js';
import { provisionUserWallet, getSignupBonusPaise } from '../src/services/walletProvisioning.js';

describe('Wallet provisioning', () => {
  test('creates a wallet and credits the default signup bonus atomically', async () => {
    const userId = new mongoose.Types.ObjectId();

    const result = await provisionUserWallet({
      userId,
      name: 'Provision Test',
      email: `provision-${uuidv4()}@example.com`,
      phone: '+919876500000',
    });

    expect(result.created).toBe(true);
    expect(result.wallet.balance).toBe(getSignupBonusPaise());

    const txn = await Transaction.findOne({
      walletId: result.wallet._id,
      idempotencyKey: `signup-bonus:${userId}`,
    });

    expect(txn).toBeTruthy();
    expect(txn.type).toBe('CREDIT');
    expect(txn.status).toBe('SUCCESS');
  });

  test('is idempotent and never credits the bonus twice', async () => {
    const userId = new mongoose.Types.ObjectId();

    const first = await provisionUserWallet({ userId });
    const second = await provisionUserWallet({ userId, applySignupBonus: true });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);

    const wallet = await Wallet.findOne({ userId });
    expect(wallet.balance).toBe(getSignupBonusPaise());

    const bonusTxns = await Transaction.countDocuments({
      walletId: first.wallet._id,
      idempotencyKey: `signup-bonus:${userId}`,
    });
    expect(bonusTxns).toBe(1);
  });

  test('clamps the bonus to the allowed 0–500 rupee range', () => {
    expect(getSignupBonusPaise(0)).toBe(0);
    expect(getSignupBonusPaise(50)).toBe(5000);
    expect(getSignupBonusPaise(100)).toBe(10000);
    expect(getSignupBonusPaise(9999)).toBe(50000);
    expect(getSignupBonusPaise(-10)).toBe(0);
  });

  test('can provision a zero-balance wallet for legacy users', async () => {
    const userId = new mongoose.Types.ObjectId();
    const result = await provisionUserWallet({ userId, applySignupBonus: false });

    expect(result.created).toBe(true);
    expect(result.bonusPaise).toBe(0);
    expect(result.wallet.balance).toBe(0);
  });

  test('allows multiple pending payment orders before a payment id exists', async () => {
    const userId = new mongoose.Types.ObjectId();
    const walletId = new mongoose.Types.ObjectId();

    const orders = await PaymentOrder.create([
      {
        userId,
        walletId,
        razorpayOrderId: `order_pending_${uuidv4()}`,
        amount: 10000,
        status: 'CREATED',
      },
      {
        userId,
        walletId,
        razorpayOrderId: `order_pending_${uuidv4()}`,
        amount: 20000,
        status: 'CREATED',
      },
    ]);

    expect(orders).toHaveLength(2);
    expect(orders[0].razorpayPaymentId).toBeUndefined();
    expect(orders[1].razorpayPaymentId).toBeUndefined();

    await PaymentOrder.deleteMany({ walletId });
  });
});
