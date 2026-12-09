import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Wallet, Transaction, LedgerEntry, Entitlement, PaywallProduct } from '../src/models/index.js';
import MainUser from '../src/Modal/Users/User.js';
import TrainingVideo from '../src/Modal/SuperAdmin/TraningVideos.js';
import { resolvePrice, hasAccess, unlock, isExplicitFreePrice } from '../src/services/paywallService.js';

const uniqueName = (label) => `${label} ${uuidv4().slice(0, 8)}`;

const makeUser = async (label, balance = 0) => {
  const user = await MainUser.create({
    name: uniqueName(label),
    email: `${uuidv4()}@example.com`,
    whatsapp_number: `+9196${Math.floor(10000000 + Math.random() * 89999999)}`,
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

describe('paywall service', () => {
  const created = { users: [], wallets: [], products: [], videos: [] };

  const track = ({ user, wallet }) => {
    created.users.push(user);
    created.wallets.push(wallet);
    return { user, wallet };
  };

  const makeResourceId = () => new mongoose.Types.ObjectId().toString();

  afterAll(async () => {
    const walletIds = created.wallets.map((wallet) => wallet._id);
    if (walletIds.length > 0) {
      const txns = await Transaction.find({ walletId: { $in: walletIds } }).select('txnId').lean();
      const txnIds = txns.map((txn) => txn.txnId);
      if (txnIds.length > 0) await LedgerEntry.deleteMany({ txnId: { $in: txnIds } });
      await Transaction.deleteMany({ walletId: { $in: walletIds } });
      await Wallet.deleteMany({ _id: { $in: walletIds } });
    }
    if (created.users.length > 0) {
      await Entitlement.deleteMany({ owner_id: { $in: created.users.map((u) => u._id) } });
      await MainUser.deleteMany({ _id: { $in: created.users.map((u) => u._id) } });
    }
    if (created.products.length > 0) {
      await PaywallProduct.deleteMany({ _id: { $in: created.products.map((p) => p._id) } });
    }
    if (created.videos.length > 0) {
      await TrainingVideo.deleteMany({ _id: { $in: created.videos.map((v) => v._id) } });
    }
  });

  test('resolvePrice falls back to the configured default (₹20 job contact)', async () => {
    const price = await resolvePrice({
      resourceType: 'JOB_APPLICATION_CONTACT',
      resourceId: makeResourceId(),
    });
    expect(price).toBe(2000);
  });

  test('resolvePrice supports employee and salon profile contact types', async () => {
    const employeePrice = await resolvePrice({
      resourceType: 'EMPLOYEE_PROFILE_CONTACT',
      resourceId: makeResourceId(),
    });
    const salonPrice = await resolvePrice({
      resourceType: 'SALON_PROFILE_CONTACT',
      resourceId: makeResourceId(),
    });

    expect(employeePrice).toBe(2000);
    expect(salonPrice).toBe(2000);
  });

  test('resolvePrice never makes a paid resource free when config is missing', async () => {
    // No JOB_POSTING catalogue row exists, so this must fall back to the hard
    // default (₹99), not to 0.
    await PaywallProduct.deleteMany({ code: 'JOB_POSTING' });

    const price = await resolvePrice({ resourceType: 'JOB_POSTING' });
    expect(price).toBe(9900);
    await expect(isExplicitFreePrice('JOB_POSTING')).resolves.toBe(false);
  });

  test('isExplicitFreePrice only accepts an explicitly priced 0', async () => {
    const product = await PaywallProduct.create({
      code: 'JOB_POSTING',
      name: 'Free job posting (explicit)',
      price_paise: 0,
    });
    created.products.push(product);

    await expect(isExplicitFreePrice('JOB_POSTING')).resolves.toBe(true);

    await PaywallProduct.deleteOne({ _id: product._id });
    created.products = created.products.filter((p) => String(p._id) !== String(product._id));

    await expect(isExplicitFreePrice('JOB_POSTING')).resolves.toBe(false);
  });

  test('resolvePrice lets the DB catalogue override the JOB_POSTING default', async () => {
    const product = await PaywallProduct.create({
      code: 'JOB_POSTING',
      name: 'Job posting override',
      price_paise: 4900,
    });
    created.products.push(product);

    const price = await resolvePrice({ resourceType: 'JOB_POSTING' });
    expect(price).toBe(4900);

    await PaywallProduct.deleteOne({ _id: product._id });
    created.products = created.products.filter((p) => String(p._id) !== String(product._id));
  });

  test('resolvePrice lets the DB catalogue override the default', async () => {
    const product = await PaywallProduct.create({
      code: 'TEST_RESOURCE_OVERRIDE',
      name: 'Test override',
      price_paise: 777,
    });
    created.products.push(product);

    const price = await resolvePrice({
      resourceType: 'TEST_RESOURCE_OVERRIDE',
      resourceId: makeResourceId(),
    });
    expect(price).toBe(777);
  });

  test('TRAINING_VIDEO uses the per-video price over the catalogue', async () => {
    const product = await PaywallProduct.findOneAndUpdate(
      { code: 'TRAINING_VIDEO' },
      {
        $set: {
          code: 'TRAINING_VIDEO',
          name: 'Training fallback',
          price_paise: 29900,
          currency: 'INR',
          is_active: true,
        },
      },
      { new: true, upsert: true }
    );
    created.products.push(product);

    const video = await TrainingVideo.create({
      title: `Video ${uuidv4()}`,
      description: 'Per-video pricing test',
      youtubeVideoId: `yt-${uuidv4().slice(0, 8)}`,
      durationInMinutes: 12,
      accessType: 'paid',
      price: 499, // rupees — must beat the ₹299 catalogue row
    });
    created.videos.push(video);

    const price = await resolvePrice({
      resourceType: 'TRAINING_VIDEO',
      resourceId: video._id,
    });
    expect(price).toBe(49900);
  });

  test('TRAINING_VIDEO falls back to the catalogue when the video has no price/plan', async () => {
    const video = await TrainingVideo.create({
      title: `Video ${uuidv4()}`,
      description: 'Fallback pricing test',
      youtubeVideoId: `yt-${uuidv4().slice(0, 8)}`,
      durationInMinutes: 8,
      accessType: 'paid',
      price: 0,
    });
    created.videos.push(video);

    const price = await resolvePrice({
      resourceType: 'TRAINING_VIDEO',
      resourceId: video._id,
    });
    expect(price).toBe(29900);
  });

  test('paid unlock debits once and creates an ACTIVE entitlement', async () => {
    const account = track(await makeUser('Paywall Paid', 10000));
    const resourceId = makeResourceId();

    const result = await unlock({
      ownerId: account.user._id,
      resourceType: 'JOB_APPLICATION_CONTACT',
      resourceId,
    });

    expect(result.is_unlocked).toBe(true);
    expect(result.amount).toBe(2000);

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(8000);

    const entitlement = await Entitlement.findOne({
      owner_id: account.user._id,
      resource_type: 'JOB_APPLICATION_CONTACT',
      resource_id: resourceId,
    });
    expect(entitlement).toBeTruthy();
    expect(entitlement.status).toBe('ACTIVE');
    expect(entitlement.price_paise).toBe(2000);
    expect(entitlement.granted_via).toBe('WALLET');
    expect(entitlement.wallet_txn_id).toBeTruthy();
  });

  test('employee profile unlock writes an entitlement, transaction and ledger entry', async () => {
    const account = track(await makeUser('Paywall Profile', 10000));
    const candidateId = makeResourceId();

    const result = await unlock({
      ownerId: account.user._id,
      resourceType: 'EMPLOYEE_PROFILE_CONTACT',
      resourceId: candidateId,
      meta: { salonId: makeResourceId(), source: 'test' },
    });

    expect(result.is_unlocked).toBe(true);
    expect(result.amount).toBe(2000);

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(8000);

    const entitlement = await Entitlement.findOne({
      owner_id: account.user._id,
      resource_type: 'EMPLOYEE_PROFILE_CONTACT',
      resource_id: candidateId,
    });
    expect(entitlement).toBeTruthy();
    expect(entitlement.price_paise).toBe(2000);
    expect(entitlement.wallet_txn_id).toBeTruthy();

    const ledger = await LedgerEntry.findOne({ txnId: entitlement.wallet_txn_id }).lean();
    expect(ledger).toBeTruthy();
    expect(ledger.balanceAfter).toBe(8000);

    const txn = await Transaction.findOne({ txnId: entitlement.wallet_txn_id }).lean();
    expect(txn).toBeTruthy();
    expect(txn.amount).toBe(2000);
  });

  test('unlocking the same resource twice never charges twice', async () => {
    const account = track(await makeUser('Paywall Replay', 10000));
    const resourceId = makeResourceId();

    const first = await unlock({
      ownerId: account.user._id,
      resourceType: 'JOB_APPLICATION_CONTACT',
      resourceId,
    });
    const second = await unlock({
      ownerId: account.user._id,
      resourceType: 'JOB_APPLICATION_CONTACT',
      resourceId,
    });

    expect(first.idempotentReplay).toBeFalsy();
    expect(second.idempotentReplay).toBe(true);

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(8000);

    const count = await Entitlement.countDocuments({
      owner_id: account.user._id,
      resource_type: 'JOB_APPLICATION_CONTACT',
      resource_id: resourceId,
    });
    expect(count).toBe(1);
  });

  test('free/Hired unlock creates an entitlement without touching the wallet', async () => {
    const account = track(await makeUser('Paywall Free', 5000));
    const resourceId = makeResourceId();

    const result = await unlock({
      ownerId: account.user._id,
      resourceType: 'JOB_APPLICATION_CONTACT',
      resourceId,
      grantedVia: 'HIRED',
      pricePaise: 0,
    });

    expect(result.free).toBe(true);
    expect(result.amount).toBe(0);
    expect(result.granted_via).toBe('HIRED');

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(5000);

    const entitlement = await Entitlement.findOne({
      owner_id: account.user._id,
      resource_type: 'JOB_APPLICATION_CONTACT',
      resource_id: resourceId,
    });
    expect(entitlement.granted_via).toBe('HIRED');
    expect(entitlement.price_paise).toBe(0);
    expect(entitlement.wallet_txn_id).toBeFalsy();
  });

  test('insufficient funds surfaces a 422 and writes no entitlement', async () => {
    const account = track(await makeUser('Paywall Poor', 100));
    const resourceId = makeResourceId();

    await expect(
      unlock({
        ownerId: account.user._id,
        resourceType: 'JOB_APPLICATION_CONTACT',
        resourceId,
      })
    ).rejects.toMatchObject({ code: 422 });

    const wallet = await Wallet.findById(account.wallet._id);
    expect(wallet.balance).toBe(100);

    const entitlement = await Entitlement.findOne({
      owner_id: account.user._id,
      resource_type: 'JOB_APPLICATION_CONTACT',
      resource_id: resourceId,
    });
    expect(entitlement).toBeNull();
  });

  test('extraOnDebit runs inside the transaction and can roll the debit back', async () => {
    const account = track(await makeUser('Paywall Hook', 10000));
    const okResource = makeResourceId();
    const failResource = makeResourceId();

    const ok = await unlock({
      ownerId: account.user._id,
      resourceType: 'JOB_APPLICATION_CONTACT',
      resourceId: okResource,
      extraOnDebit: async () => {},
    });
    expect(ok.is_unlocked).toBe(true);

    await expect(
      unlock({
        ownerId: account.user._id,
        resourceType: 'JOB_APPLICATION_CONTACT',
        resourceId: failResource,
        extraOnDebit: async () => {
          throw new Error('side effect failed');
        },
      })
    ).rejects.toBeTruthy();

    const wallet = await Wallet.findById(account.wallet._id);
    // Only the successful unlock was charged.
    expect(wallet.balance).toBe(8000);

    const failedEntitlement = await Entitlement.findOne({
      owner_id: account.user._id,
      resource_id: failResource,
    });
    expect(failedEntitlement).toBeNull();
  });

  test('hasAccess ignores expired entitlements', async () => {
    const account = track(await makeUser('Paywall Expired', 0));
    const resourceId = makeResourceId();

    await Entitlement.create({
      owner_id: account.user._id,
      resource_type: 'FEATURED_JOB',
      resource_id: resourceId,
      price_paise: 19900,
      granted_via: 'WALLET',
      status: 'ACTIVE',
      expires_at: new Date(Date.now() - 60 * 1000),
    });

    const access = await hasAccess(account.user._id, 'FEATURED_JOB', resourceId);
    expect(access).toBeNull();
  });
});
