// Database model: Lesson.
import mongoose from 'mongoose';
const { Schema } = mongoose;

const LessonSchema = new Schema({
    course: { type: Schema.Types.ObjectId, ref: 'TrainingCourse', required: true },
    title: { type: String, required: true, trim: true, maxlength: 150 },
    description: { type: String, maxlength: 1000, default: '' },
    position: { type: Number, default: 1 },
    video: {
        provider: { type: String, enum: ['youtube', 'bunny'] },
        videoId: { type: String, trim: true },
    },
    // Live class link. A lecture needs a video, a meet link, or both.
    meetLink: { type: String, trim: true, default: null },
    // YouTube has no reliable duration in the API, so admins must type it.
    // Bunny reports its own duration after encoding; admins do not need to.
    durationSeconds: {
        type: Number,
        min: 1,
        required: function () {
            return this.video?.provider === 'youtube' && Boolean(this.video?.videoId);
        },
    },
    thumbnail: { type: String, default: null },
    isFree: { type: Boolean, default: false },
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
    publishAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedByAdmin: { type: Boolean, default: false },
    onlyOne: { type: Boolean, default: false }, // true when the course is a single video
    views: { type: Number, default: 0 },
    likesCount: { type: Number, default: 0 },
    commentsCount: { type: Number, default: 0 },
}, { timestamps: true });

LessonSchema.index({ course: 1, isDeleted: 1, position: 1 });

// The database itself blocks a second video in a single course.
LessonSchema.index({ course: 1 }, {
    name: 'one_video_per_single_course',
    unique: true,
    partialFilterExpression: { onlyOne: true, isDeleted: false },
});

// At least one lecture source must exist.
LessonSchema.pre('validate', function () {
    if (!this.video?.videoId && !this.meetLink) this.invalidate('video', 'Add a video, a meet link, or both');
});

export default mongoose.model('TrainingLesson', LessonSchema);
