import mongoose from 'mongoose';

const ImportRowSchema = new mongoose.Schema({
  batch_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ImportBatch',
    required: true,
  },
  row_number: {
    type: Number,
    required: true,
  },
  raw_data: {
    type: mongoose.Schema.Types.Mixed,
    required: true,
  },
  normalized: {
    type: mongoose.Schema.Types.Mixed,
    required: true,
  },
  status: {
    type: String,
    enum: ['PENDING', 'VALID', 'DUPLICATE', 'INVALID', 'FLAGGED', 'CREATED', 'SKIPPED'],
    default: 'PENDING',
  },
  error_codes: [
    {
      type: String,
    },
  ],
  matched_business_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Salon',
  },
  created_business_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Salon',
  },
}, {
  timestamps: true,
});

const ImportRow = mongoose.model('ImportRow', ImportRowSchema);

export default ImportRow;