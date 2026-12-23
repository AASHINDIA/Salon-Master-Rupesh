import mongoose from 'mongoose';

/**
 * One row per OTP send attempt. Records who asked for the OTP (IP / account)
 * and where it was sent (masked phone + hash), so abuse can be traced and
 * counted. The plaintext OTP is never stored here.
 */
const otpSendLogSchema = new mongoose.Schema({
    ip: {
        type: String,
        default: null,
    },
    // Normalized rate-limit key (IPv4 as-is, IPv6 grouped to /64).
    ip_key: {
        type: String,
        default: null,
        index: true,
    },
    // SHA-256 of the normalized phone number; the raw number is not used as a
    // rate-limit key so a DB reader cannot trivially enumerate numbers.
    phone_hash: {
        type: String,
        required: true,
        index: true,
    },
    phone_masked: {
        type: String,
        default: '',
    },
    user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    purpose: {
        type: String,
        default: 'unknown',
    },
    status: {
        type: String,
        enum: ['PENDING', 'SENT', 'FAILED'],
        default: 'PENDING',
    },
    failure_reason: {
        type: String,
        default: null,
    },
    created_at: {
        type: Date,
        default: Date.now,
        // Keep OTP audit rows for 30 days, then let MongoDB expire them.
        expires: 60 * 60 * 24 * 30,
    },
});

otpSendLogSchema.index({ phone_hash: 1, created_at: -1 });
otpSendLogSchema.index({ ip_key: 1, created_at: -1 });
otpSendLogSchema.index({ created_at: -1 });

const OtpSendLog = mongoose.model('OtpSendLog', otpSendLogSchema);

export default OtpSendLog;
