import mongoose from 'mongoose';

/**
 * A claim is the single source of truth for "someone is trying to take over
 * this listing". It is deliberately separate from the Salon document so that
 * every attempt (including failed ones) leaves a trace.
 *
 * Status flow (v2):
 *   INITIATED -> OTP_SENT -> OTP_VERIFIED -> APPROVED
 *                                  |              (or DOCS_REQUIRED -> UNDER_REVIEW)
 *                                  +-> FAILED
 *   any non-terminal -> EXPIRED / CANCELLED
 *
 * `active` is the concurrency guard: a partial unique index on
 * { salon_id } where active = true guarantees at most one live claim per salon.
 */
const salonClaimSchema = new mongoose.Schema({
    salon_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Salon',
        required: true,
    },
    // The logged-in user who started the claim, when there is one. A claim can
    // also be started by a visitor who only proves control of the salon phone.
    claimant_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
        index: true,
    },
    // Phone the OTP was actually sent to (always the phone stored on the listing).
    whatsapp_number: {
        type: String,
        trim: true,
        required: true,
    },
    whatsapp_uid: {
        type: String,
    },
    method: {
        type: String,
        enum: ['WHATSAPP_OTP', 'DOCUMENTS', 'FIELD_AGENT'],
        default: 'WHATSAPP_OTP',
    },
    claim_type: {
        type: String,
        enum: ['NEW', 'TRANSFER', 'DISPUTE', 'MANAGER_ACCESS'],
        default: 'NEW',
        index: true,
    },
    transfer_from_user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    pending_owner_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    cooling_until: {
        type: Date,
        default: null,
    },
    submitted_at: {
        type: Date,
        default: null,
    },
    status: {
        type: String,
        enum: [
            'INITIATED',
            'OTP_SENT',
            'OTP_VERIFIED',
            'DOCS_REQUIRED',
            'UNDER_REVIEW',
            'MORE_INFO_NEEDED',
            'COOLING',
            'APPROVED',
            'REJECTED',
            'FAILED',
            'EXPIRED',
            'CANCELLED',
        ],
        default: 'INITIATED',
        index: true,
    },
    // HMAC-SHA256 of the OTP. The plaintext code is never stored.
    otp_hash: {
        type: String,
        default: null,
    },
    otp_expires_at: {
        type: Date,
        default: null,
    },
    otp_attempts: {
        type: Number,
        default: 0,
    },
    resend_count: {
        type: Number,
        default: 0,
    },
    last_sent_at: {
        type: Date,
        default: null,
    },
    // Returned once to the client that started/resumed the claim. Required on
    // verify so an OTP cannot be replayed from a different session.
    claim_token: {
        type: String,
        default: null,
    },
    trust_score: {
        type: Number,
        default: null,
    },
    trust_breakdown: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
    },
    decision_rule: {
        type: String,
        default: null,
    },
    documents: [{
        doc_type: { type: String },
        file_url: { type: String },
        file_hash: { type: String },
        status: { type: String, default: 'PENDING' },
        reviewer_note: { type: String },
        uploaded_at: { type: Date, default: Date.now },
    }],
    required_docs: {
        type: Number,
        default: 0,
    },
    reviewed_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    reviewer_note: {
        type: String,
        default: null,
    },
    claimant_statement: {
        type: String,
        default: null,
    },
    reviewed_at: {
        type: Date,
        default: null,
    },
    rejection_reason: {
        type: String,
        default: null,
    },
    // Whole claim lifetime (documents, review, etc.), separate from OTP TTL.
    expires_at: {
        type: Date,
        required: true,
        index: true,
    },
    // false for every terminal state. Used by the unique partial index.
    active: {
        type: Boolean,
        default: true,
        index: true,
    },
    ip: {
        type: String,
        default: null,
    },
    user_agent: {
        type: String,
        default: null,
    },
    device_id: {
        type: String,
        default: null,
    },
}, {
    timestamps: true,
});

// At most one live claim per salon.
salonClaimSchema.index(
    { salon_id: 1 },
    {
        name: 'uniq_active_claim_per_salon',
        unique: true,
        partialFilterExpression: { active: true },
    }
);
salonClaimSchema.index({ salon_id: 1, status: 1 });
salonClaimSchema.index({ claimant_id: 1, createdAt: -1 });
salonClaimSchema.index({ whatsapp_number: 1, last_sent_at: -1 });
salonClaimSchema.index({ ip: 1, last_sent_at: -1 });

const SalonClaim = mongoose.model('SalonClaim', salonClaimSchema);

export default SalonClaim;
