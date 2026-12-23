import mongoose from 'mongoose';

/**
 * Active/temporary OTP-send block for a phone hash or an IP key. The block
 * lifts automatically once `blocked_until` is in the past; no manual unblock
 * is needed. `offense_count` drives the escalating block duration.
 */
const otpBlockSchema = new mongoose.Schema({
    key_type: {
        type: String,
        enum: ['PHONE', 'IP'],
        required: true,
    },
    key: {
        type: String,
        required: true,
    },
    offense_count: {
        type: Number,
        default: 0,
    },
    blocked_until: {
        type: Date,
        required: true,
        index: true,
    },
    last_reason: {
        type: String,
        default: null,
    },
}, {
    timestamps: true,
});

otpBlockSchema.index({ key_type: 1, key: 1 }, { unique: true });

const OtpBlock = mongoose.model('OtpBlock', otpBlockSchema);

export default OtpBlock;
