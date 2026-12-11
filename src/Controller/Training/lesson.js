// Controller: request handling for lesson.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { View, Purchase } from '../../Modal/Training/Engagement.js';
import { sendError, toObjectId, AppError, assertId, pick, paging, searchRegex, aggregatePage, joinOne } from '../../Utils/training/http.js';
import { bustCache } from '../../Utils/training/cache.js';
import { parseVideo, parseMeetLink, playerFor } from '../../Utils/training/video.js';
import { loadManagedCourse, loadWatchableLesson, isAdmin } from '../../Utils/training/access.js';

const EDITABLE = ['title', 'description', 'position', 'durationSeconds', 'thumbnail', 'isFree'];

// Business rules for a lesson.
const checkRules = (course, lesson) => {
    if (course.category === 'free' && !lesson.isFree) throw new AppError(400, 'Free section lessons must be free');
    if (!lesson.isFree && !(course.price > 0)) throw new AppError(400, 'Set a course price before adding paid lessons');
    // YouTube policy: users must not be charged to watch an embedded YouTube video.
    if (!lesson.isFree && lesson.video?.provider === 'youtube') {
        throw new AppError(400, 'Paid lessons cannot use YouTube. Use provider "bunny".');
    }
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
            meetLink: parseMeetLink(req.body.meetLink),
            onlyOne: course.format === 'single',
        });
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
        const { video, meetLink, ...safe } = lesson;
        res.json({ lesson: safe, player, meetLink: meetLink || null });
    } catch (error) {
        sendError(res, error);
    }
};

// Bought courses (search, pages).
export const myPurchases = async (req, res) => {
    try {
        const p = paging(req.query);
        const search = req.query.search && searchRegex(req.query.search);
        res.json(await aggregatePage(Purchase, [
            { $match: { user: toObjectId(req.user._id), status: 'paid' } },
            { $sort: { createdAt: -1, _id: -1 } },
            joinOne(Course, 'course', ['title', 'thumbnail', 'category', 'format', 'isDeleted']),
            { $unwind: '$course' },
            ...(search ? [{ $match: { 'course.title': search } }] : []),
        ], p));
    } catch (error) {
        sendError(res, error);
    }
};
