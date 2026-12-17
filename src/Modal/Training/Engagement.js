// Database model: Engagement.
import mongoose from 'mongoose';
const { Schema } = mongoose;
const ref = (name) => ({ type: Schema.Types.ObjectId, ref: name, required: true });

const LikeSchema = new Schema({
    user: ref('User'),
    targetType: { type: String, enum: ['lesson', 'comment'], required: true },
    target: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true });
LikeSchema.index({ user: 1, targetType: 1, target: 1 }, { unique: true });
LikeSchema.index({ target: 1 });

const CommentSchema = new Schema({
    lesson: ref('TrainingLesson'),
    user: ref('User'),
    parent: { type: Schema.Types.ObjectId, ref: 'TrainingComment', default: null }, // one level of replies
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    likesCount: { type: Number, default: 0 },
    repliesCount: { type: Number, default: 0 },
    isPinned: { type: Boolean, default: false },
    isEdited: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false },
}, { timestamps: true });
CommentSchema.index({ lesson: 1, parent: 1, isPinned: -1, createdAt: -1 });
CommentSchema.index({ lesson: 1, parent: 1, isPinned: -1, likesCount: -1 });

const ProgressSchema = new Schema({
    user: ref('User'),
    course: ref('TrainingCourse'),
    lesson: ref('TrainingLesson'),
    positionSeconds: { type: Number, default: 0 },
    completed: { type: Boolean, default: false },
}, { timestamps: true });
ProgressSchema.index({ user: 1, lesson: 1 }, { unique: true });
// Matches the 'continue watching' query.
ProgressSchema.index({ user: 1, completed: 1, updatedAt: -1 });

// One row per user, lesson and day, so refreshing the page does not inflate views.
const ViewSchema = new Schema({
    user: ref('User'),
    lesson: ref('TrainingLesson'),
    day: { type: String, required: true },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 48 },
});
ViewSchema.index({ user: 1, lesson: 1, day: 1 }, { unique: true });

const PurchaseSchema = new Schema({
    user: ref('User'),
    course: ref('TrainingCourse'),
    // A course purchase has lesson: null. A single-lecture purchase sets lesson.
    lesson: { type: Schema.Types.ObjectId, ref: 'TrainingLesson', default: null },
    scope: { type: String, enum: ['course', 'lesson'], default: 'course' },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: ['paid', 'refunded'], default: 'paid' },
    // Funding split for this purchase (paise). Older rows may not have these;
    // refunds fall back to the latest PURCHASE ledger row in that case.
    paymentSource: { type: String, enum: ['WALLET', 'RAZORPAY', 'HYBRID', 'ADMIN'], default: null },
    walletPaise: { type: Number, default: 0 },
    gatewayPaise: { type: Number, default: 0 },
    paymentOrder: { type: Schema.Types.ObjectId, ref: 'TrainingPaymentOrder', default: null },
    razorpayOrderId: { type: String, default: null },
    razorpayPaymentId: { type: String, default: null },
    paymentIds: { type: [String], default: undefined }, // every payment ever used for this purchase
    expiresAt: { type: Date, default: null }, // null = lifetime
}, { timestamps: true });
// One row per user and target: a course, or one lecture.
PurchaseSchema.index({ user: 1, course: 1, lesson: 1 }, { unique: true });
PurchaseSchema.index({ paymentIds: 1 }, { unique: true, sparse: true });

PurchaseSchema.index({ user: 1, status: 1, createdAt: -1 });
PurchaseSchema.index({ lesson: 1, status: 1 });

export const Like = mongoose.model('TrainingLike', LikeSchema);
export const Comment = mongoose.model('TrainingComment', CommentSchema);
export const Progress = mongoose.model('TrainingProgress', ProgressSchema);
export const View = mongoose.model('TrainingView', ViewSchema);
// "TrainingPurchase" is already registered by Modal/SuperAdmin/BuyTraning.js (old video system).
export const Purchase = mongoose.model('TrainingCoursePurchase', PurchaseSchema);
