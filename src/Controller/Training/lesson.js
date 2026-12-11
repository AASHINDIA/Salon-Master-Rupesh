// Controller: request handling for lesson.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { View, Purchase } from '../../Modal/Training/Engagement.js';
import { sendError, toObjectId, AppError, assertId, pick, paging, searchRegex, aggregatePage, joinOne } from '../../Utils/training/http.js';
import { bustCache } from '../../Utils/training/cache.js';
import { parseVideo, parseMeetLink, playerFor } from '../../Utils/training/video.js';
import { loadManagedCourse, loadWatchableLesson, loadPreviewLesson, isAdmin } from '../../Utils/training/access.js';

const EDITABLE = ['title', 'description', 'position', 'durationSeconds', 'thumbnail', 'isFree', 'price'];

// Rupees, up to two decimals. 0 means "not sold separately".
const parsePrice = (value) => {
    const price = Number(value);
    if (!Number.isFinite(price) || price < 0) throw new AppError(400, 'price must be 0 or more');
    return Math.round(price * 100) / 100;
};

// Business rules for a lesson.
// Both YouTube and Bunny are allowed for paid lessons, and for free ones.
// The course price is not checked here: lectures can be prepared first and
// priced afterwards. Price 0 makes the whole course free automatically (see
// isFreeCourse in access.js), so those lectures never ask for a purchase.
const checkRules = (course, lesson) => {
    if (course.category === 'free' && !lesson.isFree) throw new AppError(400, 'Free section lessons must be free');
};

// Load a lesson the user may manage.
const loadManagedLesson = async (req) => {
    const lesson = await Lesson.findById(assertId(req.params.id));
    if (!lesson) throw new AppError(404, 'Lesson not found');
    const course = await loadManagedCourse(req, lesson.course);
    return { lesson, course };
};

// Add a lecture (video, meet link or both).
export const addLesson = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.courseId);
        if (course.isDeleted) throw new AppError(409, 'Restore the course first');
        const [taken, last] = await Promise.all([
            course.format === 'single' && Lesson.exists({ course: course._id, isDeleted: false }),
            Lesson.findOne({ course: course._id }).sort({ position: -1 }).select('position').lean(),
        ]);
        if (taken) throw new AppError(409, 'A single video course can have only one video');
        const lesson = new Lesson({
            position: (last?.position || 0) + 1,
            ...pick(req.body, EDITABLE),
            course: course._id,
            video: req.body.video ? parseVideo(req.body.video) : undefined,
            preview: req.body.preview ? parseVideo(req.body.preview) : undefined,
            meetLink: parseMeetLink(req.body.meetLink),
            onlyOne: course.format === 'single',
        });
        if (req.body.price !== undefined) lesson.price = parsePrice(req.body.price);
        if (course.category === 'free' && req.body.isFree === undefined) lesson.isFree = true;
        checkRules(course, lesson);
        await lesson.save();
        await bustCache();
        res.status(201).json(lesson);
    } catch (error) {
        sendError(res, error);
    }
};

// Edit a lecture.
export const updateLesson = async (req, res) => {
    try {
        const { lesson, course } = await loadManagedLesson(req);
        lesson.set(pick(req.body, EDITABLE));
        // null removes a source; the model still requires at least one.
        if (req.body.video !== undefined) lesson.video = req.body.video ? parseVideo(req.body.video) : undefined;
        if (req.body.preview !== undefined) lesson.preview = req.body.preview ? parseVideo(req.body.preview) : undefined;
        if (req.body.price !== undefined) lesson.price = parsePrice(req.body.price);
        if (req.body.meetLink !== undefined) lesson.meetLink = parseMeetLink(req.body.meetLink);
        checkRules(course, lesson);
        await lesson.save();
        await bustCache();
        res.json(lesson);
    } catch (error) {
        sendError(res, error);
    }
};

// Publish or schedule a lecture.
export const publishLesson = async (req, res) => {
    try {
        const { lesson, course } = await loadManagedLesson(req);
        if (lesson.isDeleted) throw new AppError(409, 'Restore the lesson first');
        const publishAt = req.body?.publishAt ? new Date(req.body.publishAt) : new Date();
        if (Number.isNaN(publishAt.getTime())) throw new AppError(400, 'Invalid publishAt');
        checkRules(course, lesson);
        lesson.set({ status: 'published', publishAt });
        await lesson.save();
        await bustCache();
        res.json(lesson);
    } catch (error) {
        sendError(res, error);
    }
};

// Hide a lecture.
export const unpublishLesson = async (req, res) => {
    try {
        const { lesson } = await loadManagedLesson(req);
        await Lesson.updateOne({ _id: lesson._id }, { $set: { status: 'draft', publishAt: null } });
        await bustCache();
        res.json({ message: 'Lesson unpublished' });
    } catch (error) {
        sendError(res, error);
    }
};

// Soft delete a lecture.
export const deleteLesson = async (req, res) => {
    try {
        const { lesson } = await loadManagedLesson(req);
        const deletedByAdmin = isAdmin(req.user) || lesson.deletedByAdmin;
        await Lesson.updateOne({ _id: lesson._id }, { $set: { isDeleted: true, deletedByAdmin } });
        await bustCache();
        res.json({ message: 'Lesson deleted' });
    } catch (error) {
        sendError(res, error);
    }
};

// Restore a lecture.
export const restoreLesson = async (req, res) => {
    try {
        const { lesson, course } = await loadManagedLesson(req);
        if (lesson.deletedByAdmin && !isAdmin(req.user)) throw new AppError(403, 'Removed by super admin');
        checkRules(course, lesson); // the course price may have changed since the delete
        if (course.format === 'single' && await Lesson.exists({ course: course._id, isDeleted: false, _id: { $ne: lesson._id } })) {
            throw new AppError(409, 'This single video course already has another video');
        }
        await Lesson.updateOne({ _id: lesson._id }, { $set: { isDeleted: false, deletedByAdmin: false } });
        await bustCache();
        res.json({ message: 'Lesson restored' });
    } catch (error) {
        sendError(res, error);
    }
};

// PUT /courses/:courseId/lessons/reorder  body: { lessonIds: [in the new order] }
export const reorderLessons = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.courseId);
        const ids = req.body.lessonIds;
        const current = (await Lesson.find({ course: course._id, isDeleted: false }).distinct('_id')).map(String);
        if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length
            || !ids.every((id) => current.includes(id))) {
            throw new AppError(400, 'Send every lesson id of this course exactly once');
        }
        await Lesson.bulkWrite(ids.map((id, i) => ({
            updateOne: { filter: { _id: id }, update: { $set: { position: i + 1 } } },
        })));
        await bustCache();
        res.json({ message: 'Order saved' });
    } catch (error) {
        sendError(res, error);
    }
};

// GET /lessons/:id/play -> the only endpoint that returns a player URL
export const playLesson = async (req, res) => {
    try {
        const { lesson, course, manager } = await loadWatchableLesson(req.user, req.params.id);
        const player = lesson.video?.videoId ? playerFor(lesson.video) : null;

        if (req.user && !manager) {
            try {
                await View.create({ user: req.user._id, lesson: lesson._id, day: new Date().toISOString().slice(0, 10) });
                await Promise.all([
                    Lesson.updateOne({ _id: lesson._id }, { $inc: { views: 1 } }),
                    Course.updateOne({ _id: course._id }, { $inc: { views: 1 } }),
                ]);
            } catch (e) {
                if (e.code !== 11000) console.error('view count:', e.message); // already counted today
            }
        }

        res.set('Cache-Control', 'no-store');
        const { video, preview, meetLink, ...safe } = lesson;
        res.json({ lesson: safe, player, meetLink: meetLink || null });
    } catch (error) {
        sendError(res, error);
    }
};

// GET /lessons/:id/preview -> free sample, no login and no purchase needed
export const previewLesson = async (req, res) => {
    try {
        const { lesson, source } = await loadPreviewLesson(req.user, req.params.id);
        res.set('Cache-Control', 'no-store');
        res.json({
            lesson: { _id: lesson._id, title: lesson.title },
            player: playerFor(source),
        });
    } catch (error) {
        sendError(res, error);
    }
};

// Bought courses and lectures (search, pages).
export const myPurchases = async (req, res) => {
    try {
        const p = paging(req.query);
        const search = req.query.search && searchRegex(req.query.search);
        res.json(await aggregatePage(Purchase, [
            { $match: { user: toObjectId(req.user._id), status: 'paid' } },
            { $sort: { createdAt: -1, _id: -1 } },
            joinOne(Course, 'course', ['title', 'thumbnail', 'category', 'format', 'isDeleted']),
            joinOne(Lesson, 'lesson', ['title', 'thumbnail', 'position', 'price']),
            { $unwind: '$course' },
            { $unwind: { path: '$lesson', preserveNullAndEmptyArrays: true } },
            ...(search ? [{ $match: { $or: [{ 'course.title': search }, { 'lesson.title': search }] } }] : []),
        ], p));
    } catch (error) {
        sendError(res, error);
    }
};
