// Database model: Provider.
import mongoose from 'mongoose';
const { Schema } = mongoose;

// A "provider" is either a salon-industry master or a company.
const ProviderSchema = new Schema({
    type: { type: String, enum: ['master', 'company'], required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    slug: { type: String, required: true, unique: true },
    headline: { type: String, trim: true, maxlength: 200 },
    bio: { type: String, maxlength: 5000 },
    profileImage: String,
    coverImage: String,
    gallery: [{ _id: false, url: { type: String, required: true }, caption: String }],
    experienceYears: { type: Number, min: 0 },
    specialties: [String],
    achievements: [String],
    website: String,
    socialLinks: { instagram: String, youtube: String, facebook: String, linkedin: String },
    ownerUser: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false },
}, { timestamps: true });

ProviderSchema.index({ type: 1, isDeleted: 1, isActive: 1, sortOrder: 1, name: 1 });

export default mongoose.model('TrainingProvider', ProviderSchema);
