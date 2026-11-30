import mongoose from 'mongoose';

/**
 * Physical verification of a listing by a field agent. Used for high-value
 * listings and for claims that cannot be resolved with documents alone.
 */
const fieldVerificationSchema = new mongoose.Schema({
    salon_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Salon',
        required: true,
        index: true,
    },
    claim_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SalonClaim',
        default: null,
    },
    agent_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true,
    },
    assigned_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    status: {
        type: String,
        enum: ['ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
        default: 'ASSIGNED',
        index: true,
    },
    due_at: {
        type: Date,
        default: null,
    },
    visited_at: {
        type: Date,
        default: null,
    },
    result: {
        type: String,
        enum: ['VERIFIED', 'NOT_FOUND', 'MISMATCH', 'REFUSED', null],
        default: null,
    },
    notes: {
        type: String,
        default: null,
    },
    photos: [{
        file_url: { type: String },
        file_hash: { type: String },
        uploaded_at: { type: Date, default: Date.now },
    }],
    location: {
        lat: { type: Number, default: null },
        lng: { type: Number, default: null },
    },
}, {
    timestamps: true,
});

fieldVerificationSchema.index({ salon_id: 1, status: 1 });
fieldVerificationSchema.index({ agent_id: 1, status: 1, due_at: 1 });

const FieldVerification = mongoose.model('FieldVerification', fieldVerificationSchema);

export default FieldVerification;
