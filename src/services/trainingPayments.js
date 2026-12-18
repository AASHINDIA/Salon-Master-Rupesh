// Training hybrid payments: order creation, Razorpay verification/webhook
// settlement, expiry and gateway refunds.
//
// Money rules:
//  - The wallet part is reserved with a HOLD while checkout is open, then
//    CAPTUREd inside the same Mongo transaction that grants every purchase.
//  - Only the gateway remainder is charged through Razorpay.
//  - If the cart changes or the wallet portion cannot be collected after the
//    gateway payment succeeds, no duplicate purchase is granted: the wallet
//    hold is released and the gateway payment is queued for refund.
import crypto from 'crypto';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Wallet, Transaction, WebhookEvent } from '../models/index.js';
import { TrainingPaymentOrder } from '../models/TrainingPaymentOrder.js';
import { Purchase } from '../Modal/Training/Engagement.js';
import Course from '../Modal/Training/Course.js';
import Lesson from '../Modal/Training/Lesson.js';
import { resolveCart, cartFingerprint } from '../Utils/training/cart.js';
import { splitPayment, publicSplit, parseWalletSelection, allocateItems, refundReceipt, MIN_GATEWAY_PAISE } from '../Utils/training/paymentSplit.js';
import { grantAccess, refundPurchase } from '../Utils/training/purchase.js';
import { ensureUserWallet } from './walletProvisioning.js';
import {
    holdWallet,
    captureHold,
    releaseHold,
    debitWallet,
} from '../modules/wallet/service.js';
import { withTransaction, isDuplicateKeyError, findAfterDuplicate } from '../core/transaction.js';
import { trainingGateway } from './trainingGateway.js';
import { logger } from '../core/logger.js';
import { AppError } from '../Utils/training/http.js';
import { isLive } from '../Utils/training/access.js';

const ORDER_TTL_MS = 20 * 60 * 1000;
const RESERVED_STALE_MS = 2 * 60 * 1000;
const EXPIRY_GRACE_MS = 5 * 60 * 1000;
const REFUND_RETRY_MS = 60 * 1000;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_.-]{8,128}$/;
// (MIN_GATEWAY_PAISE is imported from paymentSplit.js above.)

const toPlain = (doc) => (typeof doc?.toObject === 'function' ? doc.toObject() : doc);

const isUnpaidLiveStatus = (order) => ['RESERVED', 'CREATED'].includes(order.status);
const TERMINAL_UNPAID_STATUSES = ['FAILED', 'EXPIRED', 'CANCELLED', 'REFUND_PENDING', 'REFUNDED'];

const validateClientKey = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const key = String(value).trim();
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
        throw new AppError(
            400,
            'idempotencyKey must be 8-128 letters, digits, ":", ".", "_" or "-"',
            'INVALID_IDEMPOTENCY_KEY',
        );
    }
    return key;
};

const parseExpected = (value, field) => {
    if (value === undefined || value === null || value === '') return null;
    const number = Number(value);
    if (!Number.isFinite(number)) {
        throw new AppError(400, `${field} must be a number`, 'INVALID_AMOUNT');
    }
    return number;
};

const clearClientKey = async (orderId, session) => {
    await TrainingPaymentOrder.updateOne(
        { _id: orderId },
        { $unset: { clientKey: 1 } },
        session ? { session } : undefined,
    );
};

// Release the wallet hold of an order at most once. Safe to call if the hold
// was already captured/released/expired by another path.
const releaseOrderHoldInSession = async (order, session, reason = 'ORDER_RELEASED') => {
    if (!order?.walletHoldTxnId || !order.walletPaise || !order.walletId) return;
    const releaseKey = `training-order-release:${order._id}`;
    const existingRelease = await Transaction.findOne({
        walletId: order.walletId,
        idempotencyKey: releaseKey,
        status: 'SUCCESS',
    }).session(session);
    if (existingRelease) return;

    const existingCapture = await Transaction.findOne({
        walletId: order.walletId,
        idempotencyKey: `training-order-capture:${order._id}`,
        status: 'SUCCESS',
    }).session(session);
    if (existingCapture) return;

    try {
        await releaseHold(order.walletId, order.walletPaise, order.walletHoldTxnId, session, {
            idempotencyKey: releaseKey,
            referenceType: 'TRAINING_ORDER',
            referenceId: String(order._id),
            meta: { orderId: String(order._id), reason },
        });
    } catch (error) {
        const message = String(error?.message || '');
        if (/already fully used/i.test(message)) {
            // Another release/capture already consumed this hold under a
            // different key (legacy/manual path): safe to skip.
            logger.warn(
                { orderId: String(order._id), walletId: String(order.walletId), reason, err: message },
                'Wallet hold was already fully used before order release',
            );
            return;
        }
        if (/Hold transaction not found/i.test(message)) {
            logger.warn(
                { orderId: String(order._id), walletId: String(order.walletId), reason, err: message },
                'Wallet hold transaction not found while releasing order hold',
            );
            return;
        }
        if (/Insufficient held balance/i.test(message)) {
            logger.error(
                { orderId: String(order._id), walletId: String(order.walletId), reason, err: message },
                'Insufficient held balance while releasing order hold',
            );
        }
        throw error;
    }
};

const expireOrderInSession = async (order, session, nextStatus, reason) => {
    if (!isUnpaidLiveStatus(order)) return;
    await releaseOrderHoldInSession(order, session, reason);
    order.status = nextStatus;
    order.failureReason = reason;
    await order.save({ session });
    await clearClientKey(order._id, session);
};

const expireOrder = async (orderId, nextStatus, reason) => {
    await withTransaction(async (session) => {
        const order = await TrainingPaymentOrder.findById(orderId).session(session);
        if (!order) return;
        await expireOrderInSession(order, session, nextStatus, reason);
    });
};

const failReservedOrder = async (orderId, reason) => withTransaction(async (session) => {
    const order = await TrainingPaymentOrder.findById(orderId).session(session);
    if (!order || order.status !== 'RESERVED') return;
    await expireOrderInSession(order, session, 'FAILED', reason || 'RAZORPAY_ORDER_FAILED');
});

const collectWalletPortion = async (order, session) => {
    if (order.walletPaise <= 0) return { txnId: null };

    const captureKey = `training-order-capture:${order._id}`;
    const existingCapture = await Transaction.findOne({
        walletId: order.walletId,
        idempotencyKey: captureKey,
        status: 'SUCCESS',
    }).session(session);
    if (existingCapture) return { txnId: existingCapture.txnId };

    const debitKey = `training-order-debit:${order._id}`;
    const existingDebit = await Transaction.findOne({
        walletId: order.walletId,
        idempotencyKey: debitKey,
        status: 'SUCCESS',
    }).session(session);
    if (existingDebit) return { txnId: existingDebit.txnId };

    const releaseKey = `training-order-release:${order._id}`;
    const existingRelease = await Transaction.findOne({
        walletId: order.walletId,
        idempotencyKey: releaseKey,
        status: 'SUCCESS',
    }).session(session);

    if (order.walletHoldTxnId && !existingRelease) {
        try {
            const captured = await captureHold(
                order.walletId,
                order.walletHoldTxnId,
                order.walletPaise,
                session,
                { idempotencyKey: captureKey },
            );
            return { txnId: captured.captureTxn.txnId };
        } catch (error) {
            const message = String(error?.message || '');
            // Hold was already released/expired or its balance moved: fall
            // through to a fresh debit from the spendable balance.
            if (!/already fully used|Hold transaction not found|Insufficient held balance/i.test(message)) {
                throw error;
            }
        }
    }

    // Late payment after the hold was released (or a hold that never existed):
    // try to collect the wallet part from the current spendable balance.
    try {
        const debited = await debitWallet(order.walletId, order.walletPaise, uuidv4(), session, {
            idempotencyKey: debitKey,
            type: 'DEBIT',
            referenceType: 'TRAINING_ORDER',
            referenceId: String(order._id),
            meta: {
                orderId: String(order._id),
                walletPaise: order.walletPaise,
                gatewayPaise: order.gatewayPaise,
                totalPaise: order.totalPaise,
                fallback: true,
            },
        });
        return { txnId: debited.txn.txnId };
    } catch (error) {
        const message = String(error?.message || '');
        if (/Insufficient funds|Wallet not found|not active/i.test(message)) {
            return { unavailable: true };
        }
        throw error;
    }
};

const activePurchaseForItem = async (order, item, session) => {
    const filter = {
        user: order.user,
        course: item.course,
        status: 'paid',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    };
    if (item.type === 'course') filter.lesson = null;
    else filter.lesson = { $in: [null, item.lesson] };
    return Purchase.findOne(filter).session(session).lean();
};

const targetStillSellable = async (item, session) => {
    const courseQuery = Course.findById(item.course);
    if (session) courseQuery.session(session);
    const course = await courseQuery.lean();
    if (!course || !isLive(course)) return false;
    if (item.type === 'lesson') {
        const lessonQuery = Lesson.findById(item.lesson);
        if (session) lessonQuery.session(session);
        const lesson = await lessonQuery.lean();
        if (!lesson || lesson.isDeleted || !isLive(lesson)) return false;
    }
    return true;
};

const markOrderConflict = async (order, session, {
    code,
    reason,
    message,
    paymentId,
    paymentEntity,
}) => {
    const refundKey = `training-order-refund:${order._id}`;
    order.status = 'REFUND_PENDING';
    order.failureReason = reason;
    if (paymentId) order.razorpayPaymentId = String(paymentId);
    if (paymentEntity) order.rawPayment = paymentEntity;
    await releaseOrderHoldInSession(order, session, reason);
    if (!Array.isArray(order.refunds)) order.refunds = [];
    if (!order.refunds.some((refund) => refund.key === refundKey)) {
        order.refunds.push({
            key: refundKey,
            scope: 'ORDER',
            amountPaise: order.gatewayPaise,
            receipt: refundReceipt(refundKey),
            status: 'PENDING',
            reason,
        });
    }
    await order.save({ session });
    await clearClientKey(order._id, session);
    return {
        conflict: true,
        code,
        message,
        orderId: String(order._id),
        refundKey,
        refund: { key: refundKey, amountPaise: order.gatewayPaise, status: 'PENDING' },
    };
};

// ---- gateway refund processing ----

const markRefundFailure = async (orderId, refundKey, error) => {
    await TrainingPaymentOrder.updateOne(
        { _id: orderId, 'refunds.key': refundKey },
        {
            $set: {
                'refunds.$.status': 'FAILED',
                'refunds.$.error': String(error?.message || 'Gateway refund failed').slice(0, 500),
            },
        },
    ).catch(() => {});
};

export const processOrderRefund = async (orderId, refundKey) => {
    const order = await TrainingPaymentOrder.findById(orderId);
    if (!order) return null;
    const refund = order.refunds.find((row) => row.key === refundKey);
    if (!refund) return null;
    if (refund.status === 'REFUNDED') return toPlain(refund);

    const gateway = trainingGateway();
    if (!gateway.configured()) {
        await markRefundFailure(orderId, refundKey, new Error('Payment gateway is not configured'));
        throw new AppError(503, 'Payment gateway is not configured.', 'GATEWAY_NOT_CONFIGURED');
    }
    if (!order.razorpayPaymentId) {
        await markRefundFailure(orderId, refundKey, new Error('Missing Razorpay payment id'));
        throw new AppError(409, 'Payment id is missing for this refund.', 'REFUND_PAYMENT_MISSING');
    }

    let response;
    try {
        if (refund.razorpayRefundId) {
            response = await gateway.fetchRefund(refund.razorpayRefundId);
        } else {
            response = await gateway.createRefund(order.razorpayPaymentId, {
                amount: refund.amountPaise,
                speed: 'normal',
                receipt: refund.receipt || refundReceipt(refundKey),
                notes: {
                    refundKey,
                    trainingOrderId: String(order._id),
                    reason: refund.reason || 'TRAINING_REFUND',
                },
            });
        }
    } catch (error) {
        logger.error({ err: error, orderId: String(orderId), refundKey }, 'Training gateway refund failed');
        await markRefundFailure(orderId, refundKey, error);
        throw new AppError(
            502,
            'Razorpay refund failed. Retry the refund.',
            'GATEWAY_REFUND_FAILED',
            { orderId: String(orderId), refundKey },
        );
    }

    const rawStatus = String(response?.status || '').toLowerCase();
    const status = ['processed', 'refunded'].includes(rawStatus) ? 'REFUNDED' : 'PROCESSING';
    const razorpayRefundId = response?.id || refund.razorpayRefundId || null;
    await TrainingPaymentOrder.updateOne(
        { _id: order._id, 'refunds.key': refundKey },
        {
            $set: {
                'refunds.$.status': status,
                'refunds.$.razorpayRefundId': razorpayRefundId,
                'refunds.$.error': null,
            },
        },
    );
    // An order-level refund (cart conflict) finishes the order; a purchase
    // refund only refunds one granted item and leaves the paid order intact.
    if (status === 'REFUNDED' && refund.scope === 'ORDER' && order.status === 'REFUND_PENDING') {
        await TrainingPaymentOrder.updateOne(
            { _id: order._id, status: 'REFUND_PENDING' },
            { $set: { status: 'REFUNDED', failureReason: refund.reason || order.failureReason } },
        );
    }
    return { ...toPlain(refund), status, razorpayRefundId };
};

// ---- order creation ----

const orderWithWallet = (order, wallet = null) => {
    const plain = toPlain(order);
    const gateway = trainingGateway();
    const configured = gateway.configured();
    return {
        mode: plain.mode,
        order: {
            id: String(plain._id),
            status: plain.status,
            razorpayOrderId: plain.razorpayOrderId || null,
            amount: plain.gatewayPaise,
            currency: plain.currency || 'INR',
            key: configured ? gateway.keyId() : null,
            expiresAt: plain.expiresAt,
        },
        split: {
            mode: plain.mode,
            totalPaise: plain.totalPaise,
            walletPaise: plain.walletPaise,
            gatewayPaise: plain.gatewayPaise,
            minGatewayPaise: MIN_GATEWAY_PAISE,
            preference: plain.walletPreference || 'MAX',
            requestedWalletPaise: plain.requestedWalletPaise ?? null,
            gatewayConfigured: configured,
            items: (plain.items || []).map((item) => ({
                type: item.type,
                id: String(item.id),
                title: item.title || null,
                pricePaise: item.pricePaise,
                walletPaise: item.walletPaise,
                gatewayPaise: item.gatewayPaise,
            })),
        },
        ...(wallet && {
            wallet: {
                balance: wallet.balance,
                heldBalance: wallet.heldBalance,
                currency: wallet.currency,
            },
        }),
    };
};

const parseWalletSelectionOrThrow = (body) => {
    try {
        return parseWalletSelection(body);
    } catch (error) {
        if (error instanceof RangeError) {
            throw new AppError(400, error.message, 'INVALID_WALLET_AMOUNT');
        }
        throw error;
    }
};

const sameWalletSelection = (order, selection) => {
    const preference = order?.walletPreference || 'MAX';
    if (preference !== selection.preference) return false;
    if (selection.preference !== 'CUSTOM') return true;
    return Number(order?.requestedWalletPaise ?? -1) === Number(selection.requestedWalletPaise);
};

const isDuplicateOnClientKey = (error) => {
    if (!isDuplicateKeyError(error)) return false;
    const keyPattern = error?.keyPattern || {};
    const keyValue = error?.keyValue || {};
    return Object.prototype.hasOwnProperty.call(keyPattern, 'clientKey')
        || Object.prototype.hasOwnProperty.call(keyValue, 'clientKey')
        || /clientKey/i.test(String(error?.index || error?.message || ''));
};

const logOrderDuplicateKey = (error, context) => {
    logger.error(
        {
            err: error,
            code: error?.code,
            collection: error?.collection || null,
            index: error?.index || null,
            keyPattern: error?.keyPattern || null,
            keyValue: error?.keyValue || null,
            ...context,
        },
        'Training purchase order unique-key conflict',
    );
};

export const createTrainingPurchaseOrder = async ({ userId, items, body = {} }, internal = {}) => {
    const gateway = trainingGateway();
    const clientKey = validateClientKey(body.idempotencyKey);
    const selection = parseWalletSelectionOrThrow(body);
    const expectedAmountPaise = parseExpected(body.expectedAmountPaise, 'expectedAmountPaise');
    const expectedGatewayPaise = parseExpected(body.expectedGatewayPaise, 'expectedGatewayPaise');
    const expectedWalletPaise = parseExpected(body.expectedWalletPaise, 'expectedWalletPaise');

    await ensureUserWallet(userId);

    let prepared;
    try {
        prepared = await withTransaction(async (session) => {
            let wallet = await Wallet.findOne({ userId }).session(session);
            if (!wallet) throw new AppError(404, 'Wallet not found');

            const cart = await resolveCart(userId, items, { session });
            if (cart.invalid.length) {
                throw new AppError(
                    400,
                    'Some items in the cart cannot be bought. Remove them and try again.',
                    'CART_ITEMS_INVALID',
                    cart.invalid,
                );
            }
            if (expectedAmountPaise !== null && expectedAmountPaise !== cart.totalPaise) {
                throw new AppError(
                    409,
                    'The price changed. Check the new amount and try again.',
                    'PRICE_CHANGED',
                    { expectedAmountPaise, totalPaise: cart.totalPaise },
                );
            }
            if (!cart.plan.length) {
                const purchases = [...new Map(
                    cart.owned.map((row) => [String(row._id), row]),
                ).values()];
                return { type: 'all-owned', purchases, skipped: cart.skipped };
            }

            const fingerprint = cartFingerprint(cart.plan);

            if (clientKey) {
                const existing = await TrainingPaymentOrder.findOne({
                    user: userId,
                    clientKey,
                }).session(session);
                if (existing) {
                    const isLiveCreated = existing.status === 'CREATED'
                        && existing.expiresAt
                        && new Date(existing.expiresAt) > new Date();
                    const isFreshReserved = existing.status === 'RESERVED'
                        && existing.createdAt
                        && Date.now() - new Date(existing.createdAt).getTime() < RESERVED_STALE_MS;

                    if (existing.status === 'PAID' || isLiveCreated || isFreshReserved) {
                        if (existing.fingerprint !== fingerprint
                            || Number(existing.totalPaise) !== cart.totalPaise) {
                            throw new AppError(
                                409,
                                'idempotencyKey was already used for a different cart.',
                                'IDEMPOTENCY_CONFLICT',
                            );
                        }
                        if (!sameWalletSelection(existing, selection)) {
                            throw new AppError(
                                409,
                                'idempotencyKey was already used with a different payment split.',
                                'IDEMPOTENCY_CONFLICT',
                            );
                        }
                        if (existing.status === 'PAID') {
                            return { type: 'existing', order: existing, wallet, cart };
                        }
                        if (isLiveCreated) {
                            return { type: 'existing', order: existing, wallet, cart };
                        }
                        return { type: 'existing', order: existing, wallet, cart, pending: true };
                    }

                    if (isUnpaidLiveStatus(existing)) {
                        // Stale RESERVED or expired CREATED attempt: release its
                        // hold, mark terminal and clear the key, then continue
                        // creating a fresh order in this same transaction.
                        await expireOrderInSession(
                            existing,
                            session,
                            existing.status === 'RESERVED' ? 'FAILED' : 'EXPIRED',
                            existing.status === 'RESERVED'
                                ? 'ORDER_CREATION_INCOMPLETE'
                                : 'ORDER_EXPIRED',
                        );
                        wallet = await Wallet.findOne({ userId }).session(session);
                    } else {
                        // Terminal non-paid state that still carries the key.
                        // Release any legacy hold that was left behind before
                        // clearing the key and starting a fresh attempt.
                        if (TERMINAL_UNPAID_STATUSES.includes(existing.status)) {
                            await releaseOrderHoldInSession(existing, session, 'STALE_ORDER_CLEANUP');
                            wallet = await Wallet.findOne({ userId }).session(session);
                        }
                        await clearClientKey(existing._id, session);
                    }
                }
            }

            const split = splitPayment({
                totalPaise: cart.totalPaise,
                walletBalancePaise: Number(wallet.balance || 0),
                requestedWalletPaise: selection.preference === 'CUSTOM'
                    ? selection.requestedWalletPaise
                    : null,
                useWallet: selection.preference !== 'GATEWAY',
            });

            if (selection.preference === 'CUSTOM') {
                const available = Number(wallet.balance || 0);
                if (selection.requestedWalletPaise > cart.totalPaise) {
                    throw new AppError(
                        400,
                        'walletPaise cannot exceed the order total.',
                        'INVALID_WALLET_AMOUNT',
                        {
                            totalPaise: cart.totalPaise,
                            maxWalletPaise: Math.min(cart.totalPaise, available),
                        },
                    );
                }
                if (selection.requestedWalletPaise > available) {
                    throw new AppError(
                        409,
                        'Wallet balance changed. Review the updated payment split and try again.',
                        'SPLIT_CHANGED',
                        { ...publicSplit(split), availablePaise: available },
                    );
                }
            }

            if (!split.valid) {
                throw new AppError(
                    400,
                    'The remaining amount for online payment must be at least ₹1. Please add wallet balance or change your cart.',
                    'GATEWAY_AMOUNT_TOO_SMALL',
                    {
                        gatewayPaise: split.gatewayPaise,
                        minGatewayPaise: MIN_GATEWAY_PAISE,
                        ...publicSplit(split),
                    },
                );
            }
            if (expectedWalletPaise !== null && expectedWalletPaise !== split.walletPaise) {
                throw new AppError(
                    409,
                    'The payment split changed. Review the updated split and try again.',
                    'SPLIT_CHANGED',
                    { expectedWalletPaise, ...publicSplit(split) },
                );
            }
            if (expectedGatewayPaise !== null && expectedGatewayPaise !== split.gatewayPaise) {
                throw new AppError(
                    409,
                    'Your wallet balance changed. Review the new amount and try again.',
                    'SPLIT_CHANGED',
                    { expectedGatewayPaise, ...publicSplit(split) },
                );
            }

            if (split.mode === 'WALLET') {
                const allocated = allocateItems(
                    cart.plan.map((row) => ({
                        key: `${row.type}:${row.id}`,
                        pricePaise: row.pricePaise,
                    })),
                    split.walletPaise,
                );
                const allocByKey = new Map(allocated.map((row) => [row.key, row]));
                return {
                    type: 'wallet-only',
                    wallet,
                    cart,
                    split: {
                        ...split,
                        gatewayConfigured: gateway.configured(),
                        items: cart.plan.map((row) => {
                            const share = allocByKey.get(`${row.type}:${row.id}`);
                            return {
                                type: row.type,
                                id: row.id,
                                title: row.title || null,
                                pricePaise: row.pricePaise,
                                walletPaise: share.walletPaise,
                                gatewayPaise: share.gatewayPaise,
                            };
                        }),
                    },
                };
            }

            if (!gateway.configured()) {
                throw new AppError(
                    503,
                    'Online payment is not configured. Please add wallet balance.',
                    'GATEWAY_NOT_CONFIGURED',
                );
            }

            const allocated = allocateItems(
                cart.plan.map((row) => ({
                    key: `${row.type}:${row.id}`,
                    pricePaise: row.pricePaise,
                })),
                split.walletPaise,
            );
            const allocByKey = new Map(allocated.map((row) => [row.key, row]));

            const orderId = new mongoose.Types.ObjectId();
            const expiresAt = new Date(Date.now() + ORDER_TTL_MS);
            const order = new TrainingPaymentOrder({
                _id: orderId,
                user: userId,
                ...(clientKey && { clientKey }),
                fingerprint,
                items: cart.plan.map((row) => {
                    const share = allocByKey.get(`${row.type}:${row.id}`);
                    return {
                        type: row.type,
                        id: row.id,
                        course: row.course._id,
                        lesson: row.lesson?._id || null,
                        title: row.title || null,
                        pricePaise: row.pricePaise,
                        walletPaise: share.walletPaise,
                        gatewayPaise: share.gatewayPaise,
                    };
                }),
                skipped: cart.skipped,
                totalPaise: cart.totalPaise,
                walletPaise: split.walletPaise,
                gatewayPaise: split.gatewayPaise,
                mode: split.mode,
                walletPreference: selection.preference,
                requestedWalletPaise: selection.preference === 'CUSTOM'
                    ? selection.requestedWalletPaise
                    : null,
                currency: wallet.currency || 'INR',
                status: 'RESERVED',
                walletId: wallet._id,
                expiresAt,
            });

            let walletAfter = wallet;
            if (split.walletPaise > 0) {
                const held = await holdWallet(
                    wallet._id,
                    split.walletPaise,
                    uuidv4(),
                    session,
                    {
                        idempotencyKey: `training-order-hold:${orderId}`,
                        referenceType: 'TRAINING_ORDER',
                        referenceId: String(orderId),
                        meta: {
                            orderId: String(orderId),
                            userId: String(userId),
                            totalPaise: cart.totalPaise,
                            walletPaise: split.walletPaise,
                            gatewayPaise: split.gatewayPaise,
                        },
                    },
                );
                order.walletHoldTxnId = held.txn.txnId;
                walletAfter = held.wallet;
            }
            await order.save({ session });
            return { type: 'created', order, wallet: walletAfter, cart, split };
        });
    } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        const duplicateContext = {
            userId: String(userId),
            clientKey: clientKey || null,
            collection: error?.collection || null,
            index: error?.index || null,
            keyPattern: error?.keyPattern || null,
            keyValue: error?.keyValue || null,
        };

        if (!isDuplicateOnClientKey(error)) {
            logOrderDuplicateKey(error, duplicateContext);
            throw new AppError(
                409,
                'Could not create the purchase order because of a conflicting record. Please try again.',
                'ORDER_DUPLICATE_CONFLICT',
            );
        }

        if (!clientKey) {
            // A keyless order can only collide on the legacy
            // (user, clientKey) sparse index where missing clientKey is
            // indexed as null. Retrying cannot help until the migration runs.
            logOrderDuplicateKey(error, duplicateContext);
            throw new AppError(
                409,
                'Could not create the purchase order because of a duplicate payment record. Please try again shortly.',
                'ORDER_KEY_INDEX_CONFLICT',
            );
        }

        if (internal.duplicateRetry) {
            logOrderDuplicateKey(error, duplicateContext);
            throw new AppError(
                409,
                'Could not start a new payment order because another request is completing. Please try again.',
                'ORDER_RETRY_CONFLICT',
            );
        }

        // A concurrent request using the same idempotencyKey may have
        // committed its order just as this transaction tried to insert.
        // Wait briefly for the winner to become visible, then re-run the
        // normal flow so fingerprint/split checks and stale-order cleanup
        // (hold release + clientKey clear) always apply.
        const existing = await findAfterDuplicate(
            () => TrainingPaymentOrder.findOne({ user: userId, clientKey }),
            { attempts: 6, baseDelayMs: 30 },
        );
        if (!existing) {
            logOrderDuplicateKey(error, duplicateContext);
            throw new AppError(
                409,
                'Could not create the purchase order because of a conflicting record. Please try again.',
                'ORDER_DUPLICATE_CONFLICT',
            );
        }
        return createTrainingPurchaseOrder(
            { userId, items, body },
            { ...internal, duplicateRetry: true },
        );
    }

    if (prepared.type === 'all-owned') {
        return {
            purchases: prepared.purchases,
            skipped: prepared.skipped,
            alreadyPurchased: true,
            totalPaise: 0,
            wallet: null,
            transaction: null,
            idempotentReplay: false,
        };
    }

    if (prepared.type === 'wallet-only') {
        return {
            mode: 'WALLET',
            requiresGateway: false,
            totalPaise: prepared.cart.totalPaise,
            split: prepared.split,
            items: prepared.cart.resolved,
            skipped: prepared.cart.skipped,
            wallet: {
                balance: prepared.wallet.balance,
                heldBalance: prepared.wallet.heldBalance,
                currency: prepared.wallet.currency,
            },
            canPay: true,
            nextAction: 'PAY_WITH_WALLET',
        };
    }

    if (prepared.type === 'existing') {
        if (prepared.pending || (prepared.order.status === 'RESERVED' && !prepared.order.razorpayOrderId)) {
            throw new AppError(
                409,
                'This payment order is still being created. Retry in a moment.',
                'ORDER_PENDING',
            );
        }
        const wallet = await Wallet.findById(prepared.wallet._id).lean();
        return {
            ...orderWithWallet(prepared.order, wallet || prepared.wallet),
            reused: true,
            alreadyPaid: prepared.order.status === 'PAID',
            skipped: prepared.cart.skipped,
        };
    }

    // RESERVED order: wallet hold is committed. Create the gateway order for
    // only the remainder outside the database transaction.
    const order = prepared.order;
    try {
        const gatewayOrder = await gateway.createOrder({
            amount: order.gatewayPaise,
            currency: order.currency || 'INR',
            receipt: `trn_${String(order._id).slice(-24)}`,
            notes: {
                purpose: 'TRAINING_PURCHASE',
                trainingOrderId: String(order._id),
                userId: String(userId),
            },
        });
        if (!gatewayOrder?.id) throw new Error('Razorpay did not return an order id');

        const updated = await TrainingPaymentOrder.findOneAndUpdate(
            { _id: order._id, status: 'RESERVED' },
            {
                $set: {
                    razorpayOrderId: gatewayOrder.id,
                    status: 'CREATED',
                    rawOrder: {
                        id: gatewayOrder.id,
                        amount: gatewayOrder.amount,
                        currency: gatewayOrder.currency,
                        status: gatewayOrder.status,
                        receipt: gatewayOrder.receipt,
                    },
                },
            },
            { new: true },
        );
        if (!updated) throw new Error('Order was cancelled while creating the payment');
        const wallet = await Wallet.findById(order.walletId).lean();
        return {
            ...orderWithWallet(updated, wallet),
            created: true,
            items: prepared.cart.resolved,
            skipped: prepared.cart.skipped,
        };
    } catch (error) {
        logger.error(
            {
                err: error,
                orderId: String(order._id),
                razorpayStatus: error?.statusCode,
                razorpayCode: error?.error?.code,
                razorpayReason: error?.error?.reason,
                razorpayDescription: error?.error?.description,
                razorpayField: error?.error?.field,
            },
            'Could not create Razorpay training order',
        );
        await failReservedOrder(order._id, error?.message || 'RAZORPAY_ORDER_FAILED').catch((cleanupError) => {
            logger.error(
                { err: cleanupError, orderId: String(order._id) },
                'Could not fail reserved training order after Razorpay order failure',
            );
        });
        throw new AppError(
            502,
            'Could not start Razorpay payment. Please try again.',
            'RAZORPAY_ORDER_FAILED',
        );
    }
};

// ---- settlement (verify + webhook share this) ----

const buildSettledResponse = async (order, alreadyProcessed = false) => {
    const plain = toPlain(order);
    const itemsOr = (plain.items || []).map((item) => ({
        course: item.course,
        lesson: item.lesson || null,
    }));
    const [purchases, wallet] = await Promise.all([
        itemsOr.length
            ? Purchase.find({ user: plain.user, $or: itemsOr }).lean()
            : [],
        plain.walletId ? Wallet.findById(plain.walletId).lean() : null,
    ]);
    return {
        purchases,
        skipped: plain.skipped || [],
        alreadyPurchased: false,
        alreadyProcessed: Boolean(alreadyProcessed),
        idempotentReplay: Boolean(alreadyProcessed),
        totalPaise: plain.totalPaise,
        wallet: wallet
            ? { balance: wallet.balance, heldBalance: wallet.heldBalance, currency: wallet.currency }
            : null,
        split: {
            mode: plain.mode,
            totalPaise: plain.totalPaise,
            walletPaise: plain.walletPaise,
            gatewayPaise: plain.gatewayPaise,
            minGatewayPaise: MIN_GATEWAY_PAISE,
            preference: plain.walletPreference || 'MAX',
            requestedWalletPaise: plain.requestedWalletPaise ?? null,
            items: (plain.items || []).map((item) => ({
                type: item.type,
                id: String(item.id),
                title: item.title || null,
                pricePaise: item.pricePaise,
                walletPaise: item.walletPaise,
                gatewayPaise: item.gatewayPaise,
            })),
        },
        payment: {
            mode: plain.mode,
            razorpayOrderId: plain.razorpayOrderId || null,
            razorpayPaymentId: plain.razorpayPaymentId || null,
            gatewayPaise: plain.gatewayPaise,
            walletPaise: plain.walletPaise,
            walletTxnId: plain.walletCaptureTxnId || null,
        },
        order: {
            id: String(plain._id),
            status: plain.status,
            paidAt: plain.paidAt || null,
            failureReason: plain.failureReason || null,
            razorpayOrderId: plain.razorpayOrderId || null,
            razorpayPaymentId: plain.razorpayPaymentId || null,
        },
    };
};

/**
 * Settle a captured Razorpay payment into training purchases.
 * Safe to call from both the verify endpoint and the webhook; exactly one
 * caller commits the capture + grants + order PAID state.
 */
export const settleTrainingPayment = async ({
    razorpayOrderId,
    paymentId,
    paymentEntity = null,
    userId = null,
}) => {
    const preloaded = await TrainingPaymentOrder.findOne({ razorpayOrderId });
    if (!preloaded) {
        if (userId) throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
        return { ignored: true };
    }
    if (userId && String(preloaded.user) !== String(userId)) {
        throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
    }
    if (!paymentId) throw new AppError(400, 'Payment id is required.', 'PAYMENT_ID_REQUIRED');

    if (paymentEntity) {
        if (paymentEntity.order_id && String(paymentEntity.order_id) !== razorpayOrderId) {
            throw new AppError(400, 'Payment does not belong to this order.', 'PAYMENT_MISMATCH');
        }
        if (paymentEntity.amount !== undefined && Number(paymentEntity.amount) !== preloaded.gatewayPaise) {
            throw new AppError(400, 'Payment amount does not match the order.', 'PAYMENT_AMOUNT_MISMATCH');
        }
        const state = String(paymentEntity.status || '').toLowerCase();
        if (state && !['captured', 'authorized'].includes(state)) {
            throw new AppError(400, 'Payment is not captured.', 'PAYMENT_NOT_CAPTURED');
        }
    }

    const settleInTransaction = async (session) => {
            const order = await TrainingPaymentOrder.findOne({ razorpayOrderId }).session(session);
            if (!order) {
                if (userId) throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
                return { ignored: true };
            }
            if (String(order.user) !== String(preloaded.user)) {
                throw new AppError(409, 'Order owner changed.', 'ORDER_CONFLICT');
            }

            if (order.status === 'PAID') {
                return { alreadyProcessed: true, order: toPlain(order) };
            }
            if (['REFUND_PENDING', 'REFUNDED'].includes(order.status)) {
                const refundKey = `training-order-refund:${order._id}`;
                return {
                    conflict: true,
                    code: 'CART_CHANGED',
                    message: 'This payment could not be completed and is being refunded.',
                    orderId: String(order._id),
                    refundKey,
                    refund: { key: refundKey, amountPaise: order.gatewayPaise, status: order.refunds?.find((r) => r.key === refundKey)?.status || 'PENDING' },
                };
            }

            // Do not charge for a cart whose targets can no longer be granted.
            for (const item of order.items) {
                const sellable = await targetStillSellable(item, session);
                if (!sellable) {
                    return markOrderConflict(order, session, {
                        code: 'CART_CHANGED',
                        reason: 'TARGET_UNAVAILABLE',
                        message: 'An item in this order is no longer available. Your Razorpay payment will be refunded.',
                        paymentId,
                        paymentEntity,
                    });
                }
                const owned = await activePurchaseForItem(order, item, session);
                if (owned) {
                    return markOrderConflict(order, session, {
                        code: 'CART_CHANGED',
                        reason: 'ITEM_ALREADY_OWNED',
                        message: 'An item in this order was already bought. Your Razorpay payment will be refunded.',
                        paymentId,
                        paymentEntity,
                    });
                }
            }

            const walletPart = await collectWalletPortion(order, session);
            if (walletPart.unavailable) {
                return markOrderConflict(order, session, {
                    code: 'WALLET_PORTION_UNAVAILABLE',
                    reason: 'WALLET_PORTION_UNAVAILABLE',
                    message: 'Your wallet balance is no longer enough for the wallet part of this order. Your Razorpay payment will be refunded.',
                    paymentId,
                    paymentEntity,
                });
            }

            const source = order.walletPaise > 0 && order.gatewayPaise > 0
                ? 'HYBRID'
                : (order.gatewayPaise > 0 ? 'RAZORPAY' : 'WALLET');

            for (const item of order.items) {
                await grantAccess({
                    userId: String(order.user),
                    courseId: item.course,
                    lessonId: item.lesson || null,
                    amount: item.pricePaise / 100,
                    expiresAt: null,
                    paymentId,
                    // One gateway payment can grant many targets; the composite
                    // ref keeps the "payment already used" guard per target.
                    paymentRefKey: `${order._id}:${item.type}:${item.id}`,
                    walletTxnId: walletPart.txnId || null,
                    source,
                    walletPaise: item.walletPaise,
                    gatewayPaise: item.gatewayPaise,
                    razorpayOrderId,
                    razorpayPaymentId: paymentId,
                    paymentOrderId: order._id,
                    session,
                });
            }

            order.status = 'PAID';
            order.razorpayPaymentId = String(paymentId);
            order.walletCaptureTxnId = walletPart.txnId || null;
            order.paidAt = new Date();
            if (paymentEntity) order.rawPayment = paymentEntity;
            await order.save({ session });
            return { alreadyProcessed: false, order: toPlain(order) };
    };

    let result;
    let duplicateError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            result = await withTransaction(settleInTransaction);
            duplicateError = null;
            break;
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            duplicateError = error;
            // A competing settle (webhook or a second verify call) won a unique
            // key inside the transaction. Wait briefly for it to commit; if it
            // marked the order PAID this request is a safe replay. Otherwise
            // retry the transaction so it sees the new rows and handles the
            // conflict normally.
            for (let wait = 0; wait < 10; wait += 1) {
                const fresh = await TrainingPaymentOrder.findOne({ razorpayOrderId });
                if (fresh?.status === 'PAID') {
                    return { response: await buildSettledResponse(fresh, true) };
                }
                await new Promise((resolve) => setTimeout(resolve, 30 * (wait + 1)));
            }
        }
    }

    if (duplicateError) {
        // Safety net: never leave an unpaid order with a dangling hold/refund
        // missing after a unique-key race.
        result = await withTransaction(async (session) => {
            const order = await TrainingPaymentOrder.findOne({ razorpayOrderId }).session(session);
            if (!order) return { ignored: true };
            if (order.status === 'PAID') {
                return { alreadyProcessed: true, order: toPlain(order) };
            }
            if (['REFUND_PENDING', 'REFUNDED'].includes(order.status)) {
                const refundKey = `training-order-refund:${order._id}`;
                return {
                    conflict: true,
                    code: 'CART_CHANGED',
                    message: 'This payment could not be completed and is being refunded.',
                    orderId: String(order._id),
                    refundKey,
                    refund: {
                        key: refundKey,
                        amountPaise: order.gatewayPaise,
                        status: order.refunds?.find((r) => r.key === refundKey)?.status || 'PENDING',
                    },
                };
            }
            return markOrderConflict(order, session, {
                code: 'CART_CHANGED',
                reason: 'PAYMENT_CONFLICT',
                message: 'This order changed while confirming payment. Your Razorpay payment will be refunded.',
                paymentId,
                paymentEntity,
            });
        });
    }

    if (result?.ignored) return result;

    if (result.conflict) {
        if (result.orderId && result.refundKey) {
            try {
                await processOrderRefund(result.orderId, result.refundKey);
            } catch (error) {
                // The refund intent is stored; expiry job retries failed refunds.
                logger.error({ err: error, orderId: result.orderId }, 'Could not process conflict refund');
            }
        }
        return result;
    }

    return {
        response: await buildSettledResponse(result.order, result.alreadyProcessed),
    };
};

// Verify endpoint: signature + payment fetch + settle.
export const verifyTrainingPayment = async ({
    userId,
    orderId,
    razorpayOrderId,
    paymentId,
    signature,
}) => {
    if (!orderId || !mongoose.isValidObjectId(orderId)) {
        throw new AppError(400, 'Invalid purchase order id', 'INVALID_ORDER_ID');
    }
    if (!razorpayOrderId || !paymentId || !signature) {
        throw new AppError(400, 'Payment details are incomplete.', 'PAYMENT_DETAILS_REQUIRED');
    }
    const order = await TrainingPaymentOrder.findById(orderId).lean();
    if (!order || String(order.user) !== String(userId)) {
        throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
    }
    if (!order.razorpayOrderId || razorpayOrderId !== order.razorpayOrderId) {
        throw new AppError(400, 'Payment order does not match this purchase order.', 'ORDER_MISMATCH');
    }

    const gateway = trainingGateway();
    const valid = gateway.verifySignature({ orderId: razorpayOrderId, paymentId, signature });
    if (!valid) throw new AppError(400, 'Invalid payment signature.', 'INVALID_SIGNATURE');

    if (order.status === 'PAID') {
        // Idempotent replay: never call Razorpay again for an order we settled.
        const result = await settleTrainingPayment({
            razorpayOrderId,
            paymentId: order.razorpayPaymentId || paymentId,
            paymentEntity: null,
            userId,
        });
        return result.response;
    }

    let payment;
    try {
        payment = await gateway.fetchPayment(paymentId);
    } catch (error) {
        logger.error({ err: error, paymentId }, 'Could not fetch Razorpay payment');
        throw new AppError(502, 'Could not verify the payment with Razorpay. Try again.', 'PAYMENT_VERIFY_FAILED');
    }
    if (!payment || String(payment.order_id || '') !== razorpayOrderId) {
        throw new AppError(400, 'Payment does not belong to this order.', 'PAYMENT_MISMATCH');
    }
    if (Number(payment.amount) !== Number(order.gatewayPaise)) {
        throw new AppError(400, 'Payment amount does not match the order.', 'PAYMENT_AMOUNT_MISMATCH');
    }

    let status = String(payment.status || '').toLowerCase();
    if (status === 'authorized') {
        try {
            const captured = await gateway.capturePayment(
                paymentId,
                order.gatewayPaise,
                order.currency || 'INR',
            );
            payment = { ...payment, ...(captured || {}) };
            status = String(payment.status || 'captured').toLowerCase();
        } catch (error) {
            logger.error({ err: error, paymentId }, 'Could not capture Razorpay payment');
            throw new AppError(502, 'Could not capture the payment. Try again.', 'PAYMENT_CAPTURE_FAILED');
        }
    }
    if (status !== 'captured') {
        throw new AppError(
            409,
            `Payment is not captured yet (${status || 'unknown'}).`,
            'PAYMENT_NOT_CAPTURED',
        );
    }

    const paymentEntity = {
        ...payment,
        id: paymentId,
        order_id: razorpayOrderId,
        amount: Number(payment.amount),
        status: 'captured',
    };
    const result = await settleTrainingPayment({
        razorpayOrderId,
        paymentId,
        paymentEntity,
        userId,
    });
    if (result.conflict) {
        throw new AppError(
            409,
            result.message || 'The cart changed before payment completed. Your Razorpay payment will be refunded.',
            result.code || 'CART_CHANGED',
            {
                orderId: result.orderId,
                refund: result.refund || null,
            },
        );
    }
    return result.response;
};

// ---- order status / cancel ----

export const getTrainingPurchaseOrder = async ({ userId, orderId }) => {
    if (!mongoose.isValidObjectId(orderId)) {
        throw new AppError(400, 'Invalid purchase order id', 'INVALID_ORDER_ID');
    }
    const order = await TrainingPaymentOrder.findById(orderId);
    if (!order || String(order.user) !== String(userId)) {
        throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
    }
    const wallet = order.walletId ? await Wallet.findById(order.walletId).lean() : null;
    const itemsOr = (order.items || []).map((item) => ({
        course: item.course,
        lesson: item.lesson || null,
    }));
    const purchases = order.status === 'PAID' && itemsOr.length
        ? await Purchase.find({ user: order.user, $or: itemsOr }).lean()
        : [];
    return {
        ...orderWithWallet(order, wallet),
        alreadyPaid: order.status === 'PAID',
        purchases,
        failureReason: order.failureReason || null,
        refunds: (order.refunds || []).map((refund) => ({
            key: refund.key,
            scope: refund.scope,
            purchase: refund.purchase ? String(refund.purchase) : null,
            amountPaise: refund.amountPaise,
            status: refund.status,
            razorpayRefundId: refund.razorpayRefundId || null,
        })),
    };
};

export const cancelTrainingOrder = async ({ userId, orderId }) => {
    if (!mongoose.isValidObjectId(orderId)) {
        throw new AppError(400, 'Invalid purchase order id', 'INVALID_ORDER_ID');
    }
    const order = await withTransaction(async (session) => {
        const current = await TrainingPaymentOrder.findById(orderId).session(session);
        if (!current || String(current.user) !== String(userId)) {
            throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
        }
        if (current.status === 'PAID') {
            throw new AppError(409, 'This order is already paid.', 'ORDER_ALREADY_PAID');
        }
        if (['REFUND_PENDING', 'REFUNDED'].includes(current.status)) {
            throw new AppError(409, 'This order is being refunded.', 'ORDER_REFUNDING');
        }
        if (isUnpaidLiveStatus(current) || current.status === 'RESERVED') {
            await expireOrderInSession(current, session, 'CANCELLED', 'ORDER_CANCELLED');
        }
        return current;
    });
    const wallet = order.walletId ? await Wallet.findById(order.walletId).lean() : null;
    return orderWithWallet(order, wallet);
};

// Mark an unpaid order as FAILED and release its wallet hold immediately.
// Shared by the dedicated `/fail` endpoint (frontend single call after a
// failed/dismissed Razorpay checkout) and the `payment.failed` webhook.
//
// Safety rules:
//  - PAID / REFUND_PENDING / REFUNDED orders are never modified.
//  - FAILED / EXPIRED / CANCELLED orders are idempotent no-ops.
//  - The hold release + status change commit in one Mongo transaction, so a
//    failed release rolls the whole change back for a safe retry.
export const failTrainingPaymentOrder = async ({
    userId = null,
    orderId = null,
    razorpayOrderId = null,
    paymentId = null,
    reason = null,
} = {}) => {
    if (orderId && !mongoose.isValidObjectId(orderId)) {
        throw new AppError(400, 'Invalid purchase order id', 'INVALID_ORDER_ID');
    }
    if (!orderId && !razorpayOrderId) {
        throw new AppError(400, 'Purchase order reference is required.', 'ORDER_REFERENCE_REQUIRED');
    }

    const outcome = await withTransaction(async (session) => {
        const filter = orderId
            ? { _id: orderId }
            : { razorpayOrderId: String(razorpayOrderId) };
        const order = await TrainingPaymentOrder.findOne(filter).session(session);
        if (!order) {
            if (userId) throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
            return { state: 'ignored', order: null };
        }
        if (userId && String(order.user) !== String(userId)) {
            throw new AppError(404, 'Purchase order not found.', 'ORDER_NOT_FOUND');
        }
        if (order.status === 'PAID') {
            return { state: 'already-paid', order: toPlain(order) };
        }
        if (['REFUND_PENDING', 'REFUNDED'].includes(order.status)) {
            return { state: 'refunding', order: toPlain(order) };
        }
        if (!isUnpaidLiveStatus(order)) {
            return { state: 'already-failed', order: toPlain(order) };
        }

        const failureReason = (typeof reason === 'string' && reason.trim()
            ? reason.trim()
            : 'PAYMENT_FAILED').slice(0, 500);
        if (paymentId) order.lastFailedPaymentId = String(paymentId);
        await expireOrderInSession(order, session, 'FAILED', failureReason);
        return { state: 'failed', order: toPlain(order) };
    });

    if (!outcome.order) {
        return { outcome: outcome.state, order: null, wallet: null };
    }
    if (outcome.state === 'already-paid' || outcome.state === 'refunding') {
        return { outcome: outcome.state, order: outcome.order };
    }

    const wallet = outcome.order.walletId
        ? await Wallet.findById(outcome.order.walletId).lean()
        : null;
    return {
        ...orderWithWallet(outcome.order, wallet),
        outcome: outcome.state,
        alreadyFailed: outcome.state === 'already-failed',
        idempotentReplay: outcome.state === 'already-failed',
        failureReason: outcome.order.failureReason || null,
    };
};

// ---- webhook ----

export const handleTrainingWebhook = async (req, res) => {
    try {
        const gateway = trainingGateway();
        const rawBody = Buffer.isBuffer(req.body)
            ? req.body
            : (req.rawBody ? Buffer.from(req.rawBody) : Buffer.from(JSON.stringify(req.body || {})));
        const signature = req.headers?.['x-razorpay-signature'];
        if (!gateway.verifyWebhook(rawBody, signature)) {
            return res.status(400).json({ success: false, message: 'Invalid webhook signature' });
        }

        let body;
        try {
            body = JSON.parse(rawBody.toString('utf8'));
        } catch {
            return res.status(400).json({ success: false, message: 'Invalid webhook payload' });
        }

        const type = body?.event || body?.type;
        if (!type) {
            return res.status(400).json({ success: false, message: 'Missing webhook event type' });
        }
        const paymentEntityRaw = body?.payload?.payment?.entity || null;
        const refundEntity = body?.payload?.refund?.entity || null;
        const eventId = String(
            req.headers?.['x-razorpay-event-id']
            || body?.event_id
            || `${type}:${paymentEntityRaw?.id || refundEntity?.id || 'unknown'}:${body?.created_at ?? ''}`,
        );

        // Atomic claim by unique event id.
        try {
            await WebhookEvent.create({ eventId, type, payload: body, status: 'PENDING' });
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            const existing = await WebhookEvent.findOne({ eventId }).lean();
            if (existing?.status === 'PROCESSED') {
                return res.json({ success: true, duplicate: true });
            }
            const ageMs = existing?.updatedAt ? Date.now() - new Date(existing.updatedAt).getTime() : Infinity;
            if (existing?.status === 'PENDING' && ageMs < 5 * 60 * 1000) {
                return res.json({ success: true, duplicate: true, processing: true });
            }
            await WebhookEvent.updateOne({ eventId }, { $set: { status: 'PENDING' } });
        }

        try {
            if (type === 'payment.captured' || type === 'order.paid') {
                const orderEntity = body?.payload?.order?.entity || null;
                const orderId = paymentEntityRaw?.order_id || orderEntity?.id;
                const paymentId = paymentEntityRaw?.id;
                if (orderId && paymentId) {
                    const paymentEntity = {
                        ...(paymentEntityRaw || {}),
                        id: paymentId,
                        order_id: orderId,
                        amount: paymentEntityRaw?.amount,
                        status: 'captured',
                    };
                    const result = await settleTrainingPayment({
                        razorpayOrderId: orderId,
                        paymentId,
                        paymentEntity,
                    });
                    if (result?.conflict && result.orderId && result.refundKey) {
                        // settleTrainingPayment already tried the refund; it is
                        // recorded on the order for retry if the call failed.
                        logger.warn({ orderId, code: result.code }, 'Training payment conflict refund queued');
                    }
                }
            } else if (type === 'payment.failed') {
                if (paymentEntityRaw?.order_id) {
                    const failed = await failTrainingPaymentOrder({
                        razorpayOrderId: paymentEntityRaw.order_id,
                        paymentId: paymentEntityRaw.id || null,
                        reason: paymentEntityRaw.error_description
                            || paymentEntityRaw.error_reason
                            || 'PAYMENT_FAILED',
                    });
                    if (failed.outcome === 'ignored') {
                        logger.warn(
                            { razorpayOrderId: paymentEntityRaw.order_id, paymentId: paymentEntityRaw.id || null },
                            'payment.failed webhook for unknown training order ignored',
                        );
                    } else if (failed.outcome === 'already-paid' || failed.outcome === 'refunding') {
                        logger.info(
                            { razorpayOrderId: paymentEntityRaw.order_id, outcome: failed.outcome },
                            'payment.failed ignored for paid/refunding training order',
                        );
                    }
                }
            } else if (['refund.processed', 'refund.failed', 'refund.created'].includes(type)) {
                if (refundEntity?.id) {
                    const status = type === 'refund.processed'
                        ? 'REFUNDED'
                        : (type === 'refund.failed' ? 'FAILED' : 'PROCESSING');
                    await TrainingPaymentOrder.updateOne(
                        { 'refunds.razorpayRefundId': refundEntity.id },
                        { $set: { 'refunds.$.status': status, 'refunds.$.error': null } },
                    );
                }
            }

            await WebhookEvent.updateOne(
                { eventId },
                { $set: { status: 'PROCESSED', processedAt: new Date() } },
            );
            return res.json({ success: true });
        } catch (error) {
            await WebhookEvent.updateOne({ eventId }, { $set: { status: 'FAILED' } }).catch(() => {});
            logger.error({ err: error, eventId, type }, 'Training webhook processing failed');
            return res.status(500).json({ success: false, message: 'Webhook processing failed' });
        }
    } catch (error) {
        logger.error({ err: error }, 'Training webhook handler failed');
        return res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};

// ---- expiry / cleanup job ----

export const processTrainingOrderExpiry = async ({
    now = new Date(),
    reserveTimeoutMs = RESERVED_STALE_MS,
    graceMs = EXPIRY_GRACE_MS,
    refundRetryMs = REFUND_RETRY_MS,
} = {}) => {
    const summary = { failed: 0, expired: 0, refunds: 0, errors: 0 };
    const nowMs = now.getTime();

    const staleReserved = await TrainingPaymentOrder.find({
        status: 'RESERVED',
        createdAt: { $lte: new Date(nowMs - reserveTimeoutMs) },
    }).select('_id').lean();
    for (const row of staleReserved) {
        try {
            await withTransaction(async (session) => {
                const order = await TrainingPaymentOrder.findById(row._id).session(session);
                if (!order || order.status !== 'RESERVED' || order.razorpayOrderId) return;
                if (new Date(order.createdAt).getTime() > nowMs - reserveTimeoutMs) return;
                await expireOrderInSession(order, session, 'FAILED', 'ORDER_CREATION_INCOMPLETE');
                summary.failed += 1;
            });
        } catch (error) {
            summary.errors += 1;
            logger.error({ err: error, orderId: String(row._id) }, 'Could not fail stale reserved order');
        }
    }

    const staleCreated = await TrainingPaymentOrder.find({
        status: 'CREATED',
        expiresAt: { $lte: new Date(nowMs - graceMs) },
    }).select('_id').lean();
    for (const row of staleCreated) {
        try {
            await withTransaction(async (session) => {
                const order = await TrainingPaymentOrder.findById(row._id).session(session);
                if (!order || order.status !== 'CREATED') return;
                if (new Date(order.expiresAt).getTime() > nowMs - graceMs) return;
                if (order.walletId) {
                    // A capture means settlement is in progress/finished; leave
                    // the order to verify/webhook so it is never double-released.
                    const captured = await Transaction.findOne({
                        walletId: order.walletId,
                        idempotencyKey: `training-order-capture:${order._id}`,
                        status: 'SUCCESS',
                    }).session(session);
                    if (captured) return;
                }
                await expireOrderInSession(order, session, 'EXPIRED', 'ORDER_EXPIRED');
                summary.expired += 1;
            });
        } catch (error) {
            summary.errors += 1;
            logger.error({ err: error, orderId: String(row._id) }, 'Could not expire training order');
        }
    }

    const pendingRefunds = await TrainingPaymentOrder.aggregate([
        { $match: { 'refunds.status': { $in: ['PENDING', 'FAILED', 'PROCESSING'] } } },
        { $unwind: '$refunds' },
        {
            $match: {
                'refunds.status': { $in: ['PENDING', 'FAILED', 'PROCESSING'] },
                'refunds.updatedAt': { $lte: new Date(nowMs - refundRetryMs) },
            },
        },
        { $project: { _id: 0, orderId: '$_id', key: '$refunds.key' } },
    ]);
    for (const row of pendingRefunds) {
        try {
            await processOrderRefund(row.orderId, row.key);
            summary.refunds += 1;
        } catch (error) {
            summary.errors += 1;
            logger.error({ err: error, orderId: String(row.orderId), refundKey: row.key }, 'Refund retry failed');
        }
    }

    return summary;
};

// One-time repair for wallet holds left locked by older failure/expiry paths.
// Dry-run by default; pass `apply: true` to release holds and clean metadata.
export const repairStuckTrainingHolds = async ({
    apply = false,
    now = new Date(),
    graceMs = EXPIRY_GRACE_MS,
    reserveTimeoutMs = RESERVED_STALE_MS,
} = {}) => {
    const nowMs = now.getTime();
    const summary = {
        dryRun: !apply,
        scanned: 0,
        eligible: 0,
        released: 0,
        clearedKeys: 0,
        skipped: 0,
        errors: 0,
        orders: [],
    };

    const candidates = await TrainingPaymentOrder.find({
        walletHoldTxnId: { $ne: null },
        status: { $in: ['FAILED', 'EXPIRED', 'CANCELLED', 'CREATED', 'RESERVED'] },
    }).select('_id').lean();
    summary.scanned = candidates.length;

    for (const candidate of candidates) {
        try {
            const plan = await withTransaction(async (session) => {
                const order = await TrainingPaymentOrder.findById(candidate._id).session(session);
                if (!order || !order.walletHoldTxnId) return { skip: 'NO_HOLD' };
                if (order.status === 'PAID'
                    || ['REFUND_PENDING', 'REFUNDED'].includes(order.status)) {
                    return { skip: 'PAID_OR_REFUNDING' };
                }

                let nextStatus = null;
                let reason = null;
                if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(order.status)) {
                    nextStatus = order.status;
                    reason = order.failureReason || `STUCK_${order.status}`;
                } else if (order.status === 'CREATED'
                    && (order.lastFailedPaymentId || order.failureReason)) {
                    nextStatus = 'FAILED';
                    reason = order.failureReason || 'PAYMENT_FAILED';
                } else if (order.status === 'CREATED'
                    && order.expiresAt
                    && new Date(order.expiresAt).getTime() <= nowMs - graceMs) {
                    nextStatus = 'EXPIRED';
                    reason = 'ORDER_EXPIRED';
                } else if (order.status === 'RESERVED'
                    && !order.razorpayOrderId
                    && order.createdAt
                    && new Date(order.createdAt).getTime() <= nowMs - reserveTimeoutMs) {
                    nextStatus = 'FAILED';
                    reason = 'ORDER_CREATION_INCOMPLETE';
                } else {
                    return { skip: 'LIVE_OR_RECENT' };
                }

                const capture = await Transaction.findOne({
                    walletId: order.walletId,
                    idempotencyKey: `training-order-capture:${order._id}`,
                    status: 'SUCCESS',
                }).session(session);
                if (capture) return { skip: 'ALREADY_CAPTURED' };

                const release = await Transaction.findOne({
                    walletId: order.walletId,
                    idempotencyKey: `training-order-release:${order._id}`,
                    status: 'SUCCESS',
                }).session(session);
                if (release) {
                    const hadKey = Boolean(order.clientKey);
                    const needsMetadata = (order.status === 'CREATED' && nextStatus)
                        || order.failureReason !== reason
                        || hadKey;
                    if (!needsMetadata) return { skip: 'ALREADY_RELEASED_CLEAN' };
                    if (apply) {
                        let changed = false;
                        if (order.status === 'CREATED' && nextStatus) {
                            order.status = nextStatus;
                            changed = true;
                        }
                        if (order.failureReason !== reason) {
                            order.failureReason = reason;
                            changed = true;
                        }
                        if (changed) await order.save({ session });
                        if (hadKey) await clearClientKey(order._id, session);
                    }
                    return {
                        eligible: true,
                        action: 'CLEAR_METADATA',
                        reason,
                        status: apply ? order.status : nextStatus,
                        clearedKey: apply && hadKey,
                    };
                }

                if (!apply) {
                    return {
                        eligible: true,
                        action: 'RELEASE_HOLD',
                        reason,
                        status: nextStatus,
                        walletPaise: order.walletPaise,
                    };
                }

                await releaseOrderHoldInSession(order, session, reason);
                order.status = nextStatus;
                order.failureReason = reason;
                await order.save({ session });
                const hadKey = Boolean(order.clientKey);
                if (hadKey) await clearClientKey(order._id, session);
                return {
                    eligible: true,
                    action: 'RELEASE_HOLD',
                    reason,
                    status: order.status,
                    clearedKey: hadKey,
                };
            });

            if (plan.skip) {
                summary.skipped += 1;
                continue;
            }
            summary.eligible += 1;
            if (apply && plan.action === 'RELEASE_HOLD') summary.released += 1;
            if (plan.clearedKey) summary.clearedKeys += 1;
            summary.orders.push({
                orderId: String(candidate._id),
                action: plan.action,
                reason: plan.reason,
                status: plan.status,
                ...(plan.walletPaise !== undefined && { walletPaise: plan.walletPaise }),
            });
        } catch (error) {
            summary.errors += 1;
            logger.error(
                { err: error, orderId: String(candidate._id) },
                'Could not repair stuck training hold',
            );
            summary.orders.push({
                orderId: String(candidate._id),
                action: 'ERROR',
                message: String(error?.message || error),
            });
        }
    }

    return summary;
};

// Admin purchase refund: run the DB refund transaction, then send the gateway
// leg(s) to Razorpay. Safe to call again to retry a failed gateway refund.
export const refundTrainingPurchase = async ({ purchaseId, createdBy = null }) => {
    const purchase = await withTransaction((session) =>
        refundPurchase({ purchaseId, createdBy, session }));
    const orders = await TrainingPaymentOrder.find({
        'refunds.purchase': purchase._id,
        'refunds.status': { $in: ['PENDING', 'FAILED'] },
    }).lean();
    let refundError = null;
    for (const order of orders) {
        for (const refund of (order.refunds || []).filter((row) =>
            String(row.purchase) === String(purchase._id)
            && ['PENDING', 'FAILED'].includes(row.status))) {
            try {
                await processOrderRefund(order._id, refund.key);
            } catch (error) {
                refundError = error;
            }
        }
    }
    if (refundError) throw refundError;
    return purchase;
};

export default {
    createTrainingPurchaseOrder,
    verifyTrainingPayment,
    settleTrainingPayment,
    failTrainingPaymentOrder,
    getTrainingPurchaseOrder,
    cancelTrainingOrder,
    handleTrainingWebhook,
    processTrainingOrderExpiry,
    processOrderRefund,
    repairStuckTrainingHolds,
    refundTrainingPurchase,
};
