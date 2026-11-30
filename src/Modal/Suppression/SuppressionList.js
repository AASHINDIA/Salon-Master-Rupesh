import mongoose from 'mongoose';

const SuppressionListSchema = new mongoose.Schema({
  phone: {
    type: String,
    required: true,
  },
  business_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Salon',
  },
  reason: {
    type: String,
    enum: ['OWNER_OPT_OUT', 'LEGAL', 'DND', 'TAKEDOWN'],
    required: true,
  },
}, {
  timestamps: true,
});

SuppressionListSchema.index({ phone: 1 }, { unique: true });

const SuppressionList = mongoose.model('SuppressionList', SuppressionListSchema);

export default SuppressionList;