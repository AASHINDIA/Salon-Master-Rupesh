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

// An active purchase (not expired) for this exact target.
const activePaid = (extra) => ({
    ...extra,
    status: 'paid',
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
});

// Has an active purchase for the whole course.
export const hasPurchased = async (user, courseId) =>
    Boolean(user) && Boolean(await Purchase.exists(activePaid({
        user: user._id,
        course: courseId,
        lesson: null,
    })));

// Has an active purchase for one lecture.
export const hasLessonPurchased = async (user, lessonId, courseId = null) =>
    Boolean(user) && Boolean(await Purchase.exists(activePaid({
        user: user._id,
        lesson: lessonId,
        ...(courseId && { course: courseId }),
    })));

// Price 0 means the whole course is free: every lecture plays without a
// purchase, whatever its isFree flag says. Setting a price turns the normal
// paid rules back on (isFree lectures stay previews).
export const isFreeCourse = (course) =>
    course?.category === 'free' || !(Number(course?.price) > 0);

// Load a course the user may manage.
export const loadManagedCourse = async (req, id) => {
    const course = await Course.findById(assertId(id));
    if (!course) throw new AppError(404, 'Course not found');
    if (!(await canManageCourse(req.user, course))) throw new AppError(403, 'Not allowed');
    return course;
};

// Load a lecture that the public may see (live course, live lesson, visible
// provider). Managers bypass the live check.
const loadVisibleLesson = async (user, id) => {
    const lesson = await Lesson.findById(assertId(id)).lean();
    const course = lesson && await Course.findById(lesson.course).lean();
    if (!course) throw new AppError(404, 'Lesson not found');

    // Read the provider once and use it for both checks.
    const provider = course.provider && await Provider.findById(course.provider).lean();
    const manager = isAdmin(user) || Boolean(provider && !provider.isDeleted && canManageProvider(user, provider));
    const shown = !course.provider || Boolean(provider && !provider.isDeleted && provider.isActive);
    if (!manager && (!isLive(lesson) || !isLive(course) || !shown)) {
        throw new AppError(404, 'Lesson not found');
    }
    return { lesson, course, manager };
};

// The single gate used by play, comments, likes and progress.
export const loadWatchableLesson = async (user, id) => {
    const { lesson, course, manager } = await loadVisibleLesson(user, id);
    const free = lesson.isFree || isFreeCourse(course);

    if (!manager && !free) {
        if (!user) throw new AppError(401, 'Please log in', 'LOGIN_REQUIRED');
        const owns = await hasPurchased(user, course._id)
            || await hasLessonPurchased(user, lesson._id, course._id);
        if (!owns) {
            throw new AppError(
                402,
                'Buy this lecture or the full course to watch',
                'PAYMENT_REQUIRED',
            );
        }
    }
    return { lesson, course, manager };
};

// Public free sample. Uses the dedicated preview clip when present; otherwise
// a free lecture (isFree or a free course) uses its full video. Paid lectures
// without a preview clip have nothing to show.
export const loadPreviewLesson = async (user, id) => {
    const { lesson, course, manager } = await loadVisibleLesson(user, id);
    const wholeLectureFree = lesson.isFree || isFreeCourse(course);
    const source = lesson.preview?.videoId
        ? lesson.preview
        : (wholeLectureFree ? lesson.video : null);
    if (!source?.videoId) throw new AppError(404, 'No preview for this lecture', 'NO_PREVIEW');
    return { lesson, course, manager, source };
};
