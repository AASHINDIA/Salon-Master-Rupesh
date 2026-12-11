// Database model: Course.
import mongoose from 'mongoose';
const { Schema } = mongoose;

export const CATEGORIES = ['masterclass', 'corporate', 'free'];
export const FORMATS = ['single', 'series']; // single = one short video, series = lesson wise

const CourseSchema = new Schema({
    category: { type: String, enum: CATEGORIES, required: true },
    format: { type: String, enum: FORMATS, required: true },
    provider: { type: Schema.Types.ObjectId, ref: 'TrainingProvider', default: null }, // null only for free
    title: { type: String, required: true, trim: true, maxlength: 150 },
    description: { type: String, required: true, maxlength: 1000 },
    thumbnail: { type: String, default: null },
    tags: [String],
    language: { type: String, default: 'hi' },
    price: { type: Number, default: 0, min: 0 }, // 0 = nothing to buy
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
    publishAt: { type: Date, default: null }, // future date = scheduled
    isDeleted: { type: Boolean, default: false },
    deletedByAdmin: { type: Boolean, default: false },
    views: { type: Number, default: 0 },
    purchasesCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    legacyId: { type: Schema.Types.ObjectId }, // set by the migration script
}, { timestamps: true });

CourseSchema.index({ category: 1, isDeleted: 1, status: 1, publishAt: -1 });
CourseSchema.index({ provider: 1, isDeleted: 1, status: 1, publishAt: -1 });
CourseSchema.index({ views: -1 });
CourseSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

// Admin lists, newest first.
CourseSchema.index({ isDeleted: 1, createdAt: -1 });

export default mongoose.model('TrainingCourse', CourseSchema);
