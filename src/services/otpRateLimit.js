import crypto from 'crypto';
import OtpSendLog from '../Modal/OTP/OtpSendLog.js';
import OtpBlock from '../Modal/OTP/OtpBlock.js';
import { OTP_POLICY, getClientIp, maskPhone } from './otpService.js';
import { clientIpKey } from '../Utils/clientIp.js';
import { otpSendAttempts, otpBlockedTotal } from '../monitoring/metrics.js';

const OTP_HASH_SECRET =
    process.env.OTP_SECRET ||
    process.env.JWT_SECRET ||
    'salonmaster-otp-secret-change-me';

const normalizeDigits = (phone) => String(phone || '').replace(/\D/g, '');

export const hashPhone = (phone) =>
    crypto
        .createHmac('sha256', OTP_HASH_SECRET)
        .update(`otp-phone:${normalizeDigits(phone)}`)
        .digest('hex');

const resolveRequester = (req) => {
    const ip = getClientIp(req);
    let ipKey = null;
    const keySource = req?.ip ? req : (ip ? { ip } : null);
    if (keySource) {
        const key = clientIpKey(keySource);
        if (key && key !== 'unknown') ipKey = key;
    }
    return { ip, ipKey };
};

const blockInfo = (doc) => ({
    blocked: true,
    code: 'OTP_RATE_LIMITED',
    scope: doc.key_type === 'PHONE' ? 'PHONE' : 'IP',
    blockedUntil: doc.blocked_until,
    retryAfter: Math.max(
        1,
        Math.ceil((new Date(doc.blocked_until).getTime() - Date.now()) / 1000)
    ),
    message:
        doc.key_type === 'PHONE'
            ? 'Too many OTP requests for this account. Please try again later.'
            : 'Too many OTP requests from this network. Please try again later.',
});

const findActiveBlock = async ({ phoneHash, ipKey }) => {
    const now = new Date();
    const or = [{ key_type: 'PHONE', key: phoneHash }];
    if (ipKey) or.push({ key_type: 'IP', key: ipKey });

    return OtpBlock.findOne({
        $or: or,
        blocked_until: { $gt: now },
    }).sort({ blocked_until: -1 });
};

const createBlock = async ({ keyType, key, reason }) => {
    const now = Date.now();
    const existing = await OtpBlock.findOne({ key_type: keyType, key });

    let count = 1;
    if (existing) {
        const expiredAt = existing.blocked_until
            ? new Date(existing.blocked_until).getTime()
            : 0;
        const cleanLongEnough =
            expiredAt > 0 && now - expiredAt > OTP_POLICY.otpBlockResetMs;
        count = cleanLongEnough ? 1 : (existing.offense_count || 0) + 1;
    }

    const steps = OTP_POLICY.otpBlockDurationsMs;
    const duration = steps[Math.min(count - 1, steps.length - 1)];
    const blockedUntil = new Date(now + duration);

    const doc = await OtpBlock.findOneAndUpdate(
        { key_type: keyType, key },
        {
            $set: {
                blocked_until: blockedUntil,
                offense_count: count,
                last_reason: reason,
            },
        },
        { upsert: true, new: true }
    );

    try {
        otpBlockedTotal.inc({ scope: keyType });
    } catch {
        // Metrics must never break OTP sending.
    }

    return doc;
};

/**
 * Pure check: is this OTP send allowed right now?
 * Enforces:
 *  - active PHONE or IP block (auto-expires)
 *  - max 4 sends / 5 min per phone
 *  - backstop: max 25 distinct phones / 5 min per IP (shared-NAT safe)
 */
export const checkOtpSendAllowed = async ({
    req = null,
    phone,
    purpose = 'unknown',
}) => {
    const { ip, ipKey } = resolveRequester(req);
    const phoneHash = hashPhone(phone);
    const phoneMasked = maskPhone(phone);
    const context = { ip, ipKey, phoneHash, phoneMasked, purpose };

    const active = await findActiveBlock({ phoneHash, ipKey });
    if (active) {
        return { allowed: false, ...blockInfo(active) };
    }

    const since = new Date(Date.now() - OTP_POLICY.otpWindowMs);

    const phoneCount = await OtpSendLog.countDocuments({
        phone_hash: phoneHash,
        created_at: { $gte: since },
        status: { $ne: 'FAILED' },
    });

    if (phoneCount >= OTP_POLICY.maxOtpPerPhonePerWindow) {
        const doc = await createBlock({
            keyType: 'PHONE',
            key: phoneHash,
            reason: 'phone_window_limit',
        });
        return { allowed: false, ...blockInfo(doc) };
    }

    if (ipKey) {
        const distinctPhones = await OtpSendLog.distinct('phone_hash', {
            ip_key: ipKey,
            created_at: { $gte: since },
            status: { $ne: 'FAILED' },
        });

        if (
            distinctPhones.length >= OTP_POLICY.maxOtpPerIpPerWindow &&
            !distinctPhones.includes(phoneHash)
        ) {
            const doc = await createBlock({
                keyType: 'IP',
                key: ipKey,
                reason: 'ip_distinct_phone_limit',
            });
            return { allowed: false, ...blockInfo(doc) };
        }
    }

    return { allowed: true, ...context };
};

/**
 * Check + reserve a PENDING log row before calling the provider. Fails open if
 * the database is unavailable so a DB hiccup never locks genuine users out.
 */
export const beginOtpSend = async ({
    req = null,
    phone,
    userId = null,
    purpose = 'unknown',
}) => {
    try {
        const result = await checkOtpSendAllowed({ req, phone, purpose });
        if (!result.allowed) return result;

        const log = await OtpSendLog.create({
            ip: result.ip,
            ip_key: result.ipKey,
            phone_hash: result.phoneHash,
            phone_masked: result.phoneMasked,
            user_id: userId || null,
            purpose,
            status: 'PENDING',
        });

        return { ...result, allowed: true, logId: log._id };
    } catch (error) {
        console.error(
            'OTP rate-limit check failed (allowing send):',
            error.message
        );
        return { allowed: true, logId: null, failOpen: true };
    }
};

/**
 * Persist the provider outcome. FAILED rows do not count towards the limit, so
 * a provider outage never penalises a genuine user.
 */
export const finishOtpSend = async (
    logId,
    { success = false, reason = null, purpose = 'unknown' } = {}
) => {
    if (logId) {
        try {
            await OtpSendLog.updateOne(
                { _id: logId },
                {
                    $set: {
                        status: success ? 'SENT' : 'FAILED',
                        failure_reason: success ? null : (reason ? String(reason).slice(0, 300) : null),
                    },
                }
            );
        } catch (error) {
            console.error('OTP send log update failed:', error.message);
        }
    }

    try {
        otpSendAttempts.inc({
            purpose,
            result: success ? 'sent' : 'failed',
        });
    } catch {
        // Metrics must never break OTP sending.
    }
};

/**
 * Standard 429 response for blocked OTP sends. Includes Retry-After so clients
 * can show "please wait X seconds" instead of a broken screen.
 */
export const sendOtpBlockedResponse = (res, result) => {
    const retryAfter = result?.retryAfter || 60;
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
        success: false,
        code: 'OTP_RATE_LIMITED',
        message:
            result?.message ||
            'Too many OTP requests. Please try again later.',
        data: {
            scope: result?.scope || null,
            blockedUntil: result?.blockedUntil || null,
            retryAfter,
        },
    });
};
