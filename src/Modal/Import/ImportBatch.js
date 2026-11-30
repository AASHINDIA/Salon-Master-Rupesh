import mongoose from 'mongoose';

const ImportBatchSchema = new mongoose.Schema({
  created_by: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  approved_by: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
  file_name: {
    type: String,
    required: true,
  },
  file_url: {
    type: String,
    required: true,
  },
  file_hash: {
    type: String,
    required: true,
    unique: true,
  },
  source_type: {
    type: String,
    enum: ['ADMIN_ENTERED', 'IMPORTED_DIRECTORY', 'PARTNER_FEED', 'FIELD_AGENT', 'CUSTOMER_SUBMITTED', 'OWNER_PROVIDED'],
    required: true,
  },
  source_note: String,
  default_category: String,
  mode: {
    type: String,
    enum: ['SKIP_EXISTING', 'UPDATE_UNCLAIMED_ONLY'],
    default: 'SKIP_EXISTING',
  },
  publish_mode: {
    type: String,
    enum: ['DRAFT', 'PUBLISH'],
    default: 'DRAFT',
  },
  allow_no_phone: {
    type: Boolean,
    default: false,
  },
  status: {
    type: String,
    enum: [
      'UPLOADED',
      'PARSING',
      'VALIDATED',
      'AWAITING_APPROVAL',
      'PROCESSING',
      'COMPLETED',
      'FAILED',
      'CANCELLED',
      'ROLLED_BACK',
    ],
    default: 'UPLOADED',
  },
  total_rows: {
    type: Number,
    default: 0,
  },
  valid_rows: {
    type: Number,
    default: 0,
  },
  created_rows: {
    type: Number,
    default: 0,
  },
  duplicate_rows: {
    type: Number,
    default: 0,
  },
  invalid_rows: {
    type: Number,
    default: 0,
  },
  flagged_rows: {
    type: Number,
    default: 0,
  },
  last_processed_row: {
    type: Number,
    default: 0,
  },
  error_file_url: String,
}, {
  timestamps: true,
});

const ImportBatch = mongoose.model('ImportBatch', ImportBatchSchema);

export default ImportBatch;