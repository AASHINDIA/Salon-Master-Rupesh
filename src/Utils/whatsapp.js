// services/whatsappService.js
import axios from "axios";
import dotenv from "dotenv";
import { beginOtpSend, finishOtpSend } from "../services/otpRateLimit.js";

dotenv.config();

// Simple circuit breaker: after repeated provider failures, stop hammering the
// WhatsApp API for a short cool-down instead of amplifying the outage.
const providerState = { consecutiveFailures: 0, openUntil: 0 };
const PROVIDER_FAILURE_THRESHOLD = 5;
const PROVIDER_COOLDOWN_MS = 60 * 1000;

const WHATSAPP_API_KEY = process.env.WHATSAPP_API_KEY;
const WHATSAPP_SEND = process.env.WHATSAPP_SEND_OTP_URL;
const WHATSAPP_TEMPLATE_NAME = process.env.WHATSAPP_TEMPLATE_NAME || "otp";

const WHATSAPP_VERIFY = process.env.WHATSAPP_VERIFY_OTP_URL;

const WHATSAPP_TIMEOUT_MS = (() => {
    const parsed = parseInt(process.env.WHATSAPP_TIMEOUT_MS, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30000;
})();

const WHATSAPP_MAX_RETRIES = (() => {
    const parsed = parseInt(process.env.WHATSAPP_MAX_RETRIES, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
})();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryableWhatsAppError = (err) => {
    if (!err) return false;
    if (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code)) {
        return true;
    }
    if (/timeout/i.test(err.message || '')) return true;
    const status = err.response?.status;
    return status >= 500 && status <= 599;
};

const postWhatsAppWithRetry = async (url, body, headers) => {
    let lastError;
    for (let attempt = 0; attempt <= WHATSAPP_MAX_RETRIES; attempt++) {
        try {
            return await axios.post(url, body, {
                headers,
                timeout: WHATSAPP_TIMEOUT_MS,
            });
        } catch (err) {
            lastError = err;
            if (attempt >= WHATSAPP_MAX_RETRIES || !isRetryableWhatsAppError(err)) {
                throw err;
            }
            await sleep(1000 * (attempt + 1));
        }
    }
    throw lastError;
};

// Extract the UID from the provider send-OTP response
export function extractUid(responseData) {
    if (!responseData) return null;
    if (typeof responseData === "string") return responseData;
    return (
        responseData?.data?.uid ||
        responseData?.uid ||
        responseData?.id ||
        responseData?.Data?.Uid ||
        responseData?.data?.data?.uid ||
        null
    );
}

// Send OTP
// `options` captures the caller context for rate limiting and tracing:
//   { req, userId, purpose }
// The caller's IP and destination phone are recorded (phone masked + hashed)
// and 4 sends / 5 min per phone (25 distinct phones / 5 min per IP backstop)
// are enforced here, so every OTP flow shares the same protection.
export async function sendWhatsAppOtp(mobile, otp, options = {}) {
    const { req = null, userId = null, purpose = "unknown" } = options || {};
    const number = mobile;

    // Reserve the attempt before touching the provider so concurrent bursts
    // cannot slip past the limit.
    const attempt = await beginOtpSend({ req, phone: number, userId, purpose });

    if (!attempt?.allowed) {
        return {
            success: false,
            blocked: true,
            code: attempt?.code || "OTP_RATE_LIMITED",
            message: attempt?.message || "Too many OTP requests. Please try again later.",
            error: attempt?.message || "Too many OTP requests. Please try again later.",
            scope: attempt?.scope || null,
            retryAfter: attempt?.retryAfter || 60,
            blockedUntil: attempt?.blockedUntil || null,
            data: null,
            uid: null,
        };
    }

    if (Date.now() < providerState.openUntil) {
        await finishOtpSend(attempt.logId, { success: false, reason: "provider_circuit_open", purpose });
        return {
            success: false,
            error: "WhatsApp provider temporarily unavailable",
            data: null,
            uid: null,
        };
    }

    try {
        // Never log the OTP or the full phone number: logs are widely readable
        // and an OTP in a log file is a ready-made account takeover.
        console.log("Sending OTP via WhatsApp");

        const body = {
            sessionId: process.env.WHATSAPP_SESSION_ID,
            to: number,
            templateName: process.env.WHATSAPP_TEMPLATE_NAME || "otp",
            languageCode: process.env.WHATSAPP_LANGUAGE_CODE || "en",
            templateParams: [otp],
            templateBodyText: "*{{1}}* is your verification code. For your security, do not share this code.",
            header: {
                type: "image",
                id: process.env.WHATSAPP_MEDIA_ID || ""
            },
            components: [otp]
        };

        const url = WHATSAPP_SEND;

        const resp = await postWhatsAppWithRetry(
            url,
            body,
            {
                "Content-Type": "application/json",
                "X-API-Key": WHATSAPP_API_KEY
            }
        );

        console.log("WhatsApp OTP Send Response:", resp.data);

        providerState.consecutiveFailures = 0;
        providerState.openUntil = 0;
        await finishOtpSend(attempt.logId, { success: true, purpose });

        const responseData = resp.data;
        return {
            success: true,
            data: responseData,
            uid: extractUid(responseData),
        };
    } catch (err) {
        console.error("WhatsApp OTP Send Error:", err?.response?.data || err.message);

        providerState.consecutiveFailures += 1;
        if (providerState.consecutiveFailures >= PROVIDER_FAILURE_THRESHOLD) {
            providerState.openUntil = Date.now() + PROVIDER_COOLDOWN_MS;
            providerState.consecutiveFailures = 0;
            console.error("WhatsApp provider circuit opened for 60s after repeated failures");
        }

        await finishOtpSend(attempt.logId, {
            success: false,
            reason: err?.response?.data ? JSON.stringify(err.response.data) : err.message,
            purpose,
        });

        return {
            success: false,
            error: err?.response?.data || err.message,
            data: null,
            uid: null,
        };
    }
}

// Verify OTP
export async function verifyWhatsAppOtp(uid, otp) {
    try {
        console.log("Verifying OTP via WhatsApp");

        const url = `${WHATSAPP_VERIFY}?apikey=${WHATSAPP_API_KEY}&uid=${uid}&otp=${otp}`;

        const resp = await axios.get(url, {
            headers: { Accept: "application/json" },
            timeout: WHATSAPP_TIMEOUT_MS,
        });

        const data = resp?.data || {};
        console.log("WhatsApp OTP Verify Response:", data);

        return {
            success: true,
            data,
        };
    } catch (err) {
        console.error("WhatsApp OTP Verify Error:", err?.response?.data || err.message);

        return {
            success: false,
            error: err?.response?.data || err.message,
        };
    }
}