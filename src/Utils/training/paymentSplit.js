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

/**
 * Split a cart total into the wallet part and the gateway part.
 *
 * - wallet balance covers the total  -> mode WALLET
 * - wallet balance is 0              -> mode RAZORPAY
 * - anything in between              -> mode HYBRID
 */
export const splitPayment = ({ totalPaise, walletBalancePaise }) => {
    const total = Math.max(0, Math.round(Number(totalPaise) || 0));
    const balance = Math.max(0, Math.floor(Number(walletBalancePaise) || 0));
    const walletPaise = Math.min(total, balance);
    const gatewayPaise = total - walletPaise;
    const mode = gatewayPaise === 0
        ? PAYMENT_MODES.WALLET
        : (walletPaise === 0 ? PAYMENT_MODES.RAZORPAY : PAYMENT_MODES.HYBRID);
    return {
        mode,
        totalPaise: total,
        walletPaise,
        gatewayPaise,
        walletAfterPaise: balance - walletPaise,
    };
};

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

export default { PAYMENT_MODES, splitPayment, allocateItems, refundReceipt, toPaise };
