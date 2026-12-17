import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Wallet, Transaction, LedgerEntry } from '../src/models/index.js';
import MainUser from '../src/Modal/Users/User.js';
import { debit } from '../src/services/walletDebit.js';

const uniqueName = (label) => `${label} ${uuidv4().slice(0, 8)}`;

const makeUser = async (label, balance = 0) => {
  const user = await MainUser.create({
    name: uniqueName(label),
    email: `${uuidv4()}@example.com`,
    whatsapp_number: `+9198${Math.floor(10000000 + Math.random() * 89999999)}`,
    domain_type: 'salon',
    imported: true,
  });

  const wallet = await Wallet.create({
    userId: user._id,
    balance,
    heldBalance: 0,
    currency: 'INR',
    status: 'ACTIVE',
  });

  return { user, wallet };
};

describe('debit() service', () => {
  const created = { users: [], wallets: [] };

  afterAll(async () => {
    const walletIds = created.wallets.map((wallet) => wallet._id);
    if (walletIds.length > 0) {
      const txns = await Transaction.find({ walletId: { $in: walletIds } })
        .select('txnId')
        .lean();
      const txnIds = txns.map((txn) => txn.txnId);
      if (txnIds.length > 0) {
        await LedgerEntry.deleteMany({ txnId: { $in: txnIds } });
      }
      await Transaction.deleteMany({ walletId: { $in: walletIds } });
      await Wallet.deleteMany({ _id: { $in: walletIds } });
    }
    if (created.users.length > 0) {
      await MainUser.deleteMany({ _id: { $in: created.users.map((u) => u._id) } });
    }
  });

  const track = ({ user, wallet }) => {
    created.users.push(user);
    created.wallets.push(wallet);
    return { user, wallet };
  };

  test('debits by user name and records a DEBIT transaction + ledger entry', async () => {
    const account = track(await makeUser('Debit Basic', 10000));

    const result = await debit(account.user.name, 2500);

    expect(result.amount).toBe(2500);
    expect(result.type).toBe('DEBIT');
    expect(result.wallet.balance).toBe(7500);
    expect(result.idempotentReplay).toBe(false);

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(7500);

    const txn = await Transaction.findOne({
      walletId: account.wallet._id,
      idempotencyKey: result.idempotencyKey,
    });
    expect(txn).toBeTruthy();
    expect(txn.type).toBe('DEBIT');
    expect(txn.amount).toBe(2500);

    const ledger = await LedgerEntry.findOne({ txnId: txn.txnId });
    expect(ledger.direction).toBe('DEBIT');
    expect(ledger.amount).toBe(2500);
    expect(ledger.balanceAfter).toBe(7500);
  });

  test('accepts a dynamic transaction type', async () => {
    const account = track(await makeUser('Debit Type', 10000));

    const result = await debit(account.user._id, 500, { type: 'refund' });

    expect(result.transaction.type).toBe('REFUND');

    const stored = await Transaction.findById(result.transaction._id);
    expect(stored.type).toBe('REFUND');
  });

  test('records the paired CREDIT leg when creditTo is supplied', async () => {
    const source = track(await makeUser('Debit Source', 10000));
    const target = track(await makeUser('Debit Target', 0));

    const result = await debit(source.user.name, 3000, {
      creditTo: target.user.name,
    });

    expect(result.wallet.balance).toBe(7000);
    expect(result.credit).toBeTruthy();
    expect(result.credit.wallet.balance).toBe(3000);

    const debitTxn = await Transaction.findOne({
      walletId: source.wallet._id,
      idempotencyKey: result.idempotencyKey,
    });
    const creditTxn = await Transaction.findOne({
      walletId: target.wallet._id,
      idempotencyKey: result.idempotencyKey,
    });

    expect(debitTxn.referenceType).toBe('TRANSFER');
    expect(creditTxn.referenceType).toBe('TRANSFER');
    expect(creditTxn.type).toBe('CREDIT');

    const ledgerCount = await LedgerEntry.countDocuments({
      txnId: { $in: [debitTxn.txnId, creditTxn.txnId] },
    });
    expect(ledgerCount).toBe(2);
  });

  test('replays the same idempotency key without debiting twice', async () => {
    const account = track(await makeUser('Debit Repeat', 10000));
    const idempotencyKey = `debit-repeat-${uuidv4()}`;

    const first = await debit(account.user.name, 1000, { idempotencyKey });
    const second = await debit(account.user.name, 1000, { idempotencyKey });

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.wallet.balance).toBe(9000);

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(9000);

    const count = await Transaction.countDocuments({
      walletId: account.wallet._id,
      idempotencyKey,
    });
    expect(count).toBe(1);
  });

  test('rolls back the debit when the paired credit cannot be written', async () => {
    const source = track(await makeUser('Debit Atomic Source', 1000));
    const target = track(await makeUser('Debit Atomic Target', 0));

    await expect(
      debit(source.user.name, 5000, { creditTo: target.user.name })
    ).rejects.toMatchObject({ code: 422 });

    const sourceWallet = await Wallet.findById(source.wallet._id);
    const targetWallet = await Wallet.findById(target.wallet._id);

    expect(sourceWallet.balance).toBe(1000);
    expect(targetWallet.balance).toBe(0);

    const txns = await Transaction.countDocuments({
      walletId: { $in: [source.wallet._id, target.wallet._id] },
    });
    expect(txns).toBe(0);
  });

  test('supports the object form and rupee amounts', async () => {
    const account = track(await makeUser('Debit Object', 10000));

    const result = await debit({
      user: account.user.name,
      rupees: 12,
      idempotencyKey: `debit-object-${uuidv4()}`,
    });

    expect(result.amount).toBe(1200);
    expect(result.wallet.balance).toBe(8800);
  });

  test('lazily creates a zero-balance wallet for legacy users', async () => {
    const user = await MainUser.create({
      name: uniqueName('Debit Legacy'),
      email: `${uuidv4()}@example.com`,
      whatsapp_number: `+9197${Math.floor(10000000 + Math.random() * 89999999)}`,
      domain_type: 'salon',
      imported: true,
    });
    created.users.push(user);

    await expect(debit(user.name, 100)).rejects.toMatchObject({ code: 422 });

    const wallet = await Wallet.findOne({ userId: user._id });
    expect(wallet).toBeTruthy();
    expect(wallet.balance).toBe(0);
    created.wallets.push(wallet);
  });
});

describe('training sendError', () => {
  test('maps explicit 503 transaction timeout errors instead of a generic 500', async () => {
    const { sendError } = await import('../src/Utils/training/http.js');
    const error = Object.assign(
      new Error('Transaction timed out while waiting for the database. Please try again.'),
      {
        name: 'TransactionTimeoutError',
        status: 503,
        code: 'TRANSACTION_TIMEOUT',
      },
    );
    const res = {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };

    sendError(res, error);

    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({
      message: 'Transaction timed out while waiting for the database. Please try again.',
      code: 'TRANSACTION_TIMEOUT',
    });
  });
});

describe('withTransaction deadline', () => {
  test('retries transient transaction conflicts and then succeeds', async () => {
    const { withTransaction } = await import('../src/core/transaction.js');
    let attempts = 0;
    const result = await withTransaction(async () => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error('write conflict'), { code: 112 });
      }
      return 'ok';
    }, { deadlineMs: 2000 });

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  test('fails fast with 503 TRANSACTION_TIMEOUT instead of retrying for 120s', async () => {
    const { withTransaction } = await import('../src/core/transaction.js');
    const startedAt = Date.now();
    await expect(withTransaction(async () => {
      throw Object.assign(new Error('write conflict'), { code: 112 });
    }, { deadlineMs: 1000 })).rejects.toMatchObject({
      status: 503,
      code: 'TRANSACTION_TIMEOUT',
    });
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });
});
