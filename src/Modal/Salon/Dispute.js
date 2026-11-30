import mongoose from 'mongoose';

const disputeEvidenceSchema = new mongoose.Schema({
    submitted_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
    },
    party: {
        type: String,
        enum: ['OWNER', 'CLAIMANT', 'ADMIN'],
        required: true,
    },
    doc_type: {
        type: String,
        default: 'OTHER',
    },
    file_url: {
        type: String,
        default: null,
    },
    file_hash: {
        type: String,
        default: null,
    },
    note: {
        type: String,
        default: null,
    },
    createdAt: {
        type: Date,
        default: Date.now,
    },
}, { _id: true });

/**
 * A dispute is opened against an already VERIFIED listing. It never changes
 * ownership directly; an admin decision or an explicit owner acceptance does.
 */
const disputeSchema = new mongoose.Schema({
    salon_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Salon',
        required: true,
    },
    current_owner_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
    },
    claimant_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true,
    },
    claim_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SalonClaim',
        default: null,
    },
    status: {
        type: String,
        enum: [
            'OPEN',
            'OWNER_NOTIFIED',
            'AWAITING_RESPONSES',
            'UNDER_REVIEW',
            'RESOLVED',
            'WITHDRAWN',
            'EXPIRED',
        ],
        default: 'OPEN',
        index: true,
    },
    // true while the dispute is not in a terminal state. Used by the unique
    // partial index so a salon can only have one live dispute.
    open: {
        type: Boolean,
        default: true,
    },
    reason_code: {
        type: String,
        enum: [
            'I_AM_OWNER',
            'OWNER_SOLD',
            'PARTNER',
            'FORMER_EMPLOYEE_CLAIMING',
            'FRAUD',
            'OTHER',
        ],
        default: 'I_AM_OWNER',
    },
    claimant_statement: {
        type: String,
        default: null,
    },
    owner_statement: {
        type: String,
        default: null,
    },
    owner_response: {
        type: String,
        enum: ['PENDING', 'CONTEST', 'ACCEPT', 'CO_OWNER', 'NO_RESPONSE'],
        default: 'PENDING',
    },
    owner_response_due: {
        type: Date,
        default: null,
    },
    evidence: [disputeEvidenceSchema],
    resolution: {
        type: String,
        enum: [
            'OWNER_RETAINED',
            'OWNERSHIP_TRANSFERRED',
            'CO_OWNERSHIP',
            'REJECTED_AS_ABUSE',
        ],
        default: null,
    },
    resolution_note: {
        type: String,
        default: null,
    },
    resolved_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    resolved_at: {
        type: Date,
        default: null,
    },
}, {
    timestamps: true,
});

// One live dispute per salon.
disputeSchema.index(
    { salon_id: 1 },
    {
        name: 'uniq_open_dispute_per_salon',
        unique: true,
        partialFilterExpression: { open: true },
    }
);
disputeSchema.index({ status: 1, createdAt: -1 });

const Dispute = mongoose.model('Dispute', disputeSchema);

export default Dispute;
