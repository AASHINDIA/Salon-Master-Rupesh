// Utility helpers: hybrid payment split for training purchases.
//
// A cart can be paid from two sources in one checkout:
//   - the user's spendable wallet balance (balance, never heldBalance)
//   - the remainder through Razorpay
//
// Everything here is pure math on integer paise. The server always recomputes
// the split from the live wallet balance; clients only display it.
import crypto from 'crypto';

export const PAYMENT_MODES = Object.freeze({
    WALLET: 'WALLET',
    HYBRID: 'HYBRID',
    RAZORPAY: 'RAZORPAY',
});

export const toPaise = (rupees) => {
    const paise = Math.round(Number(rupees) * 100);
    return Number.isFinite(paise) && paise > 0 ? paise : 0;
};

// Razorpay minimum online amount: INR 1.00 = 100 paise.
export const MIN_GATEWAY_PAISE = 100;

const toNonNegativePaise = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return Math.max(0, Math.floor(number));
};

/**
 * Parse the optional wallet selection from a quote/order body.
 *
 * - `{ useWallet: false }`           -> GATEWAY (use no wallet)
 * - `{ walletPaise: 12345 }`         -> CUSTOM (use exactly this much)
 * - `{ useWallet: true }` / omitted  -> MAX (use as much as possible)
 *
 * `walletPaise` takes precedence over `useWallet` when present.
 */
export const parseWalletSelection = (body = {}) => {
    const hasWalletPaise = body?.walletPaise !== undefined
        && body?.walletPaise !== null
        && body?.walletPaise !== '';
    const hasUseWallet = body?.useWallet !== undefined && body?.useWallet !== null;

    if (hasUseWallet && typeof body.useWallet !== 'boolean') {
        throw new RangeError('useWallet must be true or false');
    }
    if (hasWalletPaise) {
        const raw = body.walletPaise;
        const value = typeof raw === 'number'
            ? raw
            : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
        if (!Number.isInteger(value) || value < 0) {
            throw new RangeError('walletPaise must be a non-negative integer amount in paise');
        }
        if (body.useWallet === false && value > 0) {
            throw new RangeError('walletPaise cannot be greater than 0 when useWallet is false');
        }
        // Zero wallet means the same as paying the full amount through Razorpay.
        if (value === 0) return { preference: 'GATEWAY', requestedWalletPaise: 0 };
        return { preference: 'CUSTOM', requestedWalletPaise: value };
    }
    if (body?.useWallet === false) {
        return { preference: 'GATEWAY', requestedWalletPaise: 0 };
    }
    return { preference: 'MAX', requestedWalletPaise: null };
};

/**
 * Split a cart total into the wallet part and the gateway part.
 *
 * - default / useWallet true -> use as much wallet as possible
 * - useWallet false          -> pay everything through Razorpay
 * - requestedWalletPaise     -> use the user's chosen wallet amount
 *
 * Every split respects Razorpay's INR 1.00 (100 paise) minimum. When a
 * chosen/max wallet amount would leave an online amount between 1 and 99
 * paise:
 *  - MAX selection with enough balance uses the full wallet instead
 *  - otherwise the wallet amount is reduced to leave exactly 100 paise online
 */
export const splitPayment = ({
    totalPaise,
    walletBalancePaise,
    requestedWalletPaise = null,
    useWallet,
} = {}) => {
    const total = Math.max(0, Math.round(Number(totalPaise) || 0));
    const balance = toNonNegativePaise(walletBalancePaise);
    const maxWallet = Math.min(total, balance);
    const isCustom = requestedWalletPaise !== null && requestedWalletPaise !== undefined;
    const preference = isCustom ? 'CUSTOM' : (useWallet === false ? 'GATEWAY' : 'MAX');

    let desired = isCustom
        ? toNonNegativePaise(requestedWalletPaise)
        : (preference === 'GATEWAY' ? 0 : maxWallet);
    let walletPaise = Math.min(desired, maxWallet);
    let adjusted = false;
    let adjustReason = null;

    if (isCustom && desired > maxWallet) {
        adjusted = true;
        adjustReason = 'CLAMPED_TO_BALANCE';
    }

    let gatewayPaise = total - walletPaise;

    if (gatewayPaise > 0 && gatewayPaise < MIN_GATEWAY_PAISE) {
        const canUseFullWallet = balance >= total;
        if (preference === 'MAX' && canUseFullWallet) {
            walletPaise = total;
            gatewayPaise = 0;
            adjusted = walletPaise !== desired;
            adjustReason = 'FULL_WALLET_FOR_MIN_GATEWAY';
        } else if (preference === 'MAX' && total >= MIN_GATEWAY_PAISE) {
            walletPaise = total - MIN_GATEWAY_PAISE;
            gatewayPaise = MIN_GATEWAY_PAISE;
            adjusted = walletPaise !== desired;
            adjustReason = 'ADJUSTED_TO_MIN_GATEWAY';
        } else if (preference === 'CUSTOM' && desired >= total && canUseFullWallet) {
            walletPaise = total;
            gatewayPaise = 0;
        } else if (preference === 'CUSTOM' && total >= MIN_GATEWAY_PAISE) {
            walletPaise = Math.min(walletPaise, total - MIN_GATEWAY_PAISE);
            gatewayPaise = total - walletPaise;
            adjusted = true;
            adjustReason = 'ADJUSTED_TO_MIN_GATEWAY';
        } else {
            // A valid split is impossible: a non-zero gateway below 100 paise.
            adjusted = true;
            adjustReason = 'GATEWAY_BELOW_MINIMUM';
        }
    }

    const valid = gatewayPaise === 0 || gatewayPaise >= MIN_GATEWAY_PAISE;
    const mode = gatewayPaise === 0
        ? PAYMENT_MODES.WALLET
        : (walletPaise === 0 ? PAYMENT_MODES.RAZORPAY : PAYMENT_MODES.HYBRID);

    return {
        mode,
        totalPaise: total,
        walletPaise,
        gatewayPaise,
        walletBalancePaise: balance,
        maxWalletPaise: maxWallet,
        walletAfterPaise: Math.max(0, balance - walletPaise),
        minGatewayPaise: MIN_GATEWAY_PAISE,
        preference,
        requestedWalletPaise: isCustom ? desired : null,
        adjusted,
        adjustReason,
        valid,
    };
};

export const publicSplit = (split) => ({
    mode: split.mode,
    totalPaise: split.totalPaise,
    walletPaise: split.walletPaise,
    gatewayPaise: split.gatewayPaise,
    walletBalancePaise: split.walletBalancePaise,
    maxWalletPaise: split.maxWalletPaise,
    walletAfterPaise: split.walletAfterPaise,
    minGatewayPaise: split.minGatewayPaise,
    preference: split.preference,
    requestedWalletPaise: split.requestedWalletPaise,
    adjusted: split.adjusted,
    adjustReason: split.adjustReason,
    valid: split.valid,
});

/**
 * Allocate the wallet portion across cart items proportionally, using the
 * largest-remainder method so the per-item parts always add up exactly to
 * `walletPaise`. The result is deterministic for the same input order.
 *
 * @param {Array<{ key: string, pricePaise: number }>} items
 * @param {number} walletPaise
 * @returns {Array<{ key: string, pricePaise: number, walletPaise: number, gatewayPaise: number }>}
 */
export const allocateItems = (items = [], walletPaise = 0) => {
    const rows = items.map((item) => {
        const price = Math.max(0, Math.round(Number(item.pricePaise) || 0));
        return { ...item, pricePaise: price };
    });
    const total = rows.reduce((sum, row) => sum + row.pricePaise, 0);
    const target = Math.max(0, Math.min(total, Math.floor(Number(walletPaise) || 0)));

    if (!rows.length || total === 0 || target === 0) {
        return rows.map((row) => ({ ...row, walletPaise: 0, gatewayPaise: row.pricePaise }));
    }
    if (target >= total) {
        return rows.map((row) => ({ ...row, walletPaise: row.pricePaise, gatewayPaise: 0 }));
    }

    const shares = rows.map((row, index) => {
        const exact = (row.pricePaise * target) / total;
        const floor = Math.floor(exact);
        return { index, floor, remainder: exact - floor };
    });

    let leftover = target - shares.reduce((sum, share) => sum + share.floor, 0);
    const ranked = [...shares].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    const bonus = new Set();
    for (let i = 0; i < ranked.length && leftover > 0; i += 1) {
        bonus.add(ranked[i].index);
        leftover -= 1;
    }

    const walletByIndex = new Map(
        shares.map((share) => [
            share.index,
            Math.min(rows[share.index].pricePaise, share.floor + (bonus.has(share.index) ? 1 : 0)),
        ]),
    );

    return rows.map((row, index) => {
        const walletPart = walletByIndex.get(index) || 0;
        return { ...row, walletPaise: walletPart, gatewayPaise: row.pricePaise - walletPart };
    });
};

// Razorpay `receipt` is capped at 40 characters; keep a stable short form of
// any internal refund key so retries can find/match the same refund.
export const refundReceipt = (key) =>
    `trf_${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 28)}`;

export default { PAYMENT_MODES, MIN_GATEWAY_PAISE, splitPayment, publicSplit, parseWalletSelection, allocateItems, refundReceipt, toPaise };
