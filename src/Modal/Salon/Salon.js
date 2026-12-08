import mongoose from 'mongoose';
import { config } from '../../Config/index.js';

const salonSchema = new mongoose.Schema({
  identification_number: {
    type: String,
  },
  brand_name: {
    type: String,
  },

  isProfileCompleted: {
    type: Boolean,
    default: false,
  },
  is_claimed: {
    type: Boolean,
    default: false,
    index: true,
  },
  claimed_at: {
    type: Date,
  },
  // Ownership is explicit. `user_id` is kept for backward compatibility with
  // older code paths, but `owner_id` is the authoritative owner pointer.
  owner_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    index: true,
  },
  claim_status: {
    type: String,
    enum: ['UNCLAIMED', 'PENDING', 'VERIFIED', 'DISPUTED', 'SUSPENDED'],
    default: 'UNCLAIMED',
    index: true,
  },
  claim_locked_until: {
    type: Date,
  },
  phone_source: {
    type: String,
    enum: ['OWNER', 'FIELD_AGENT', 'CUSTOMER', 'IMPORT'],
    default: 'OWNER',
  },
  phone_updated_at: {
    type: Date,
  },
  // Sensitive fields (name/address/phone) stay frozen after a claim or
  // ownership change for a short cooling period.
  sensitive_frozen_until: {
    type: Date,
  },
  dispute_frozen: {
    type: Boolean,
    default: false,
  },
  is_high_value: {
    type: Boolean,
    default: false,
    index: true,
  },
  phone_verified_at: {
    type: Date,
  },
  merged_into: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Salon',
    default: null,
  },
  is_deleted: {
    type: Boolean,
    default: false,
    index: true,
  },
  source: {
    type: String,
    enum: ['app', 'csv'],
    default: 'app',
  },
  // Phase 5: Unclaimed listing creation fields
  listing_status: {
    type: String,
    enum: ['DRAFT', 'PUBLISHED', 'HIDDEN', 'CLOSED'],
    default: 'DRAFT',
  },
  // Soft-delete audit for admin-managed listings
  deleted_at: {
    type: Date,
  },
  deleted_by: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
  delete_reason: String,
  source_type: {
    type: String,
    enum: ['ADMIN_ENTERED', 'IMPORTED_DIRECTORY', 'PARTNER_FEED', 'FIELD_AGENT', 'CUSTOMER_SUBMITTED', 'OWNER_PROVIDED'],
    default: 'ADMIN_ENTERED',
  },
  source_note: String,
  import_batch_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ImportBatch',
  },
  external_ref: String, // For idempotent re-imports
  alt_phone: String,
  data_quality_score: {
    type: Number,
    default: 0, // 0-100 completeness score
  },
  geocode_status: {
    type: String,
    enum: ['PENDING', 'SUCCESS', 'FAILED'],
    default: 'PENDING',
  },
  is_suppressed: {
    type: Boolean,
    default: false,
  },
  slug: {
    type: String,
    unique: true,
    sparse: true,
  },
  unique_name: {
    type: String,

  },
  salon_name: {
    type: String,
  },
  year_of_start: {
    type: Number,
  },
  address: {
    country: {
      type: String,
      trim: true,
    },
    state: {
      type: String,
      trim: true,
    },
    city: {
      type: String,
      trim: true,
    },
    pincode: {
      type: String,
      trim: true,
    },
    address_line: {
      type: String,
      trim: true,
    },
    landmark: {
      type: String,
      trim: true,
    },
    formatted_address: {
      type: String,
      trim: true,
    },
    countryIsoCode: {
      type: String,
      trim: true // Store ISO code for country lookup
    },
    stateIsoCode: {
      type: String,
      trim: true // Store ISO code for state lookup
    }
  },
  contact_number: {
    type: String,
  },
  whatsapp_number: {
    type: String,
  },
  company_name: {
    type: String,
  },
  registered_address: {
    type: String,
  },
  gst_number: {
    type: String,
  },
  pan_number: {
    type: String,
  },
  instagram_link: {
    type: String,
  },
  facebook_link: {
    type: String,
  },
  youtube_link: {
    type: String,
  },
  shop_area: {
    type: Number,
    default: 0.00
  },
  female_employees_count: {
    type: Number,
    default: 0
  },
  male_employees_count: {
    type: Number,
    default: 0
  },
  managers_count: {
    type: Number,
    default: 0
  },
  payment_credit: {
    type: Number,
    default: 0.00
  },
  image_path: {
    type: String,
  },
  // Additional gallery images uploaded by an admin
  images: {
    type: [String],
    default: [],
  },
  location: {
    type: String,
  },
  requires_employee_recruitment: {
    type: Boolean,
    default: false
  },
  requires_product_training: {
    type: Boolean,
    default: false
  },
  requires_product_order: {
    type: Boolean,
    default: false
  },
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  // Monthly free job-posting allowance. The salon may publish up to
  // `free_limit` jobs per calendar month without paying; after that every job
  // uses the paid paywall flow. `free_limit` defaults to the configured value
  // (0 = always paid) and can be overridden per salon by an admin.
  job_posting_quota: {
    free_limit: {
      type: Number,
      default: () => config.paywall.jobPostingFreeLimit,
      min: 0
    },
    free_used: {
      type: Number,
      default: 0,
      min: 0
    },
    // First day (UTC) of the month the `free_used` counter belongs to.
    period_start: {
      type: Date,
      default: null
    },
    updated_at: {
      type: Date,
      default: null
    }
  },
}, {
  timestamps: true // Adds createdAt and updatedAt fields
});

// Virtual for total employees count
salonSchema.virtual('total_employees_count').get(function () {
  return this.female_employees_count + this.male_employees_count + this.managers_count;
});

// Indexes for better query performance
// Indexes for better query performance

salonSchema.index({ brand_name: 1 });
salonSchema.index({ user_id: 1 });



const Salon = mongoose.model('Salon', salonSchema);

export default Salon;