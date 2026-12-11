// Utility helpers: access.
import Provider from '../../Modal/Training/Provider.js';
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { AppError, assertId } from './http.js';

// Is super admin.
export const isAdmin = (user) => user?.domain_type === 'superadmin';

export const requireAdmin = (user) => {
    if (!isAdmin(user)) throw new AppError(403, 'Super admin only');
};

// Super admin manages everything. A company or master login manages only its own profile.
export const canManageProvider = (user, provider) =>
    Boolean(user) && (isAdmin(user) || String(provider?.ownerUser || '') === String(user._id));

// May this user manage this course.
export const canManageCourse = async (user, course) => {
    if (!user) return false;
    if (isAdmin(user)) return true;
    if (!course.provider) return false; // free section belongs to the super admin
    const provider = await Provider.findById(course.provider).lean();
    return Boolean(provider && !provider.isDeleted && canManageProvider(user, provider));
};

// "Live" = what the public can see. Scheduling needs no cron job: it is only a date filter.
export const live = () => ({ isDeleted: false, status: 'published', publishAt: { $lte: new Date() } });
export const isLive = (doc) =>
    !doc.isDeleted && doc.status === 'published' && doc.publishAt && new Date(doc.publishAt) <= new Date();

// Is the profile public.
export const providerVisible = async (providerId) =>
    !providerId || Boolean(await Provider.exists({ _id: providerId, isDeleted: false, isActive: true }));

// Has an active purchase.
export const hasPurchased = async (user, courseId) =>
    Boolean(user) && Boolean(await Purchase.exists({
        user: user._id,
        course: courseId,
        status: 'paid',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    }));

// Load a course the user may manage.
export const loadManagedCourse = async (req, id) => {
    const course = await Course.findById(assertId(id));
    if (!course) throw new AppError(404, 'Course not found');
    if (!(await canManageCourse(req.user, course))) throw new AppError(403, 'Not allowed');
    return course;
};

// The single gate used by play, comments, likes and progress.
export const loadWatchableLesson = async (user, id) => {
    const lesson = await Lesson.findById(assertId(id)).lean();
    const course = lesson && await Course.findById(lesson.course).lean();
    if (!course) throw new AppError(404, 'Lesson not found');

    // Read the provider once and use it for both checks.
    const provider = course.provider && await Provider.findById(course.provider).lean();
    const manager = isAdmin(user) || Boolean(provider && !provider.isDeleted && canManageProvider(user, provider));
    const shown = !course.provider || Boolean(provider && !provider.isDeleted && provider.isActive);
    if (!manager) {
        if (!isLive(lesson) || !isLive(course) || !shown) {
            throw new AppError(404, 'Lesson not found');
        }
        if (!lesson.isFree) {
            if (!user) throw new AppError(401, 'Please log in', 'LOGIN_REQUIRED');
            if (!(await hasPurchased(user, course._id))) {
                throw new AppError(402, 'Buy this course to watch', 'PAYMENT_REQUIRED');
            }
        }
    }
    return { lesson, course, manager };
};
