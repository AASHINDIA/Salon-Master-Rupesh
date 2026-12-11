// Controller: request handling for engagement.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Like, Comment, Progress } from '../../Modal/Training/Engagement.js';
import { sendError, toObjectId, AppError, assertId, paging, pageResult, searchRegex, aggregatePage, joinOne } from '../../Utils/training/http.js';
import { loadWatchableLesson, live } from '../../Utils/training/access.js';

const AUTHOR = 'name profileImage'; // change to match your User model

// Validate comment text.
const cleanText = (text) => {
    const value = typeof text === 'string' ? text.trim() : '';
    if (!value || value.length > 2000) throw new AppError(400, 'Comment must be 1 to 2000 characters');
    return value;
};

// Load a comment and check access.
const loadComment = async (req) => {
    const comment = await Comment.findById(assertId(req.params.id));
    if (!comment || comment.isDeleted) throw new AppError(404, 'Comment not found');
    const access = await loadWatchableLesson(req.user, comment.lesson);
    return { comment, ...access };
};

// Idempotent: tapping twice or retrying never counts twice.
const setLike = async (user, targetType, target, Model, liked) => {
    const key = { user: user._id, targetType, target };
    let changed = false;
    if (liked) {
        try {
            changed = Boolean((await Like.updateOne(key, { $setOnInsert: key }, { upsert: true })).upsertedCount);
        } catch (e) { if (e.code !== 11000) throw e; }
    } else {
        changed = Boolean((await Like.deleteOne(key)).deletedCount);
    }
    // Update and read the counter in one call.
    const doc = await (changed
        ? Model.findByIdAndUpdate(target, { $inc: { likesCount: liked ? 1 : -1 } }, { new: true })
        : Model.findById(target)).select('likesCount').lean();
    return { liked, likesCount: doc?.likesCount || 0 };
};

// Like / unlike a lesson.
export const likeLesson = (liked) => async (req, res) => {
    try {
        const { lesson } = await loadWatchableLesson(req.user, req.params.id);
        res.json(await setLike(req.user, 'lesson', lesson._id, Lesson, liked));
    } catch (error) {
        sendError(res, error);
    }
};

// Like / unlike a comment.
export const likeComment = (liked) => async (req, res) => {
    try {
        const { comment } = await loadComment(req);
        res.json(await setLike(req.user, 'comment', comment._id, Comment, liked));
    } catch (error) {
        sendError(res, error);
    }
};

// Mark comments liked by this user.
const withMyLikes = async (user, comments) => {
    const mine = user
        ? await Like.find({ user: user._id, targetType: 'comment', target: { $in: comments.map((c) => c._id) } }).distinct('target')
        : [];
    const set = new Set(mine.map(String));
    return comments.map((c) => ({
        ...c,
        ...(c.isDeleted && { text: '[deleted]', user: null }),
        likedByMe: set.has(String(c._id)),
    }));
};

// Send one page of comments.
const sendComments = async (req, res, filter, sort) => {
    const p = paging(req.query);
    const [items, total] = await Promise.all([
        Comment.find(filter).sort(sort).skip(p.skip).limit(p.limit).populate('user', AUTHOR).lean(),
        Comment.countDocuments(filter),
    ]);
    res.json(pageResult(await withMyLikes(req.user, items), total, p));
};

// GET /lessons/:id/comments?sort=top|new
export const listComments = async (req, res) => {
    try {
        const { lesson } = await loadWatchableLesson(req.user, req.params.id);
        const filter = { lesson: lesson._id, parent: null, $or: [{ isDeleted: false }, { repliesCount: { $gt: 0 } }] };
        const sort = req.query.sort === 'new'
            ? { isPinned: -1, createdAt: -1 }
            : { isPinned: -1, likesCount: -1, createdAt: -1 };
        if (req.query.search) filter.text = searchRegex(req.query.search);
        await sendComments(req, res, filter, sort);
    } catch (error) {
        sendError(res, error);
    }
};

// Replies of a comment.
export const listReplies = async (req, res) => {
    try {
        const parent = await Comment.findById(assertId(req.params.id)).lean();
        if (!parent) throw new AppError(404, 'Comment not found');
        await loadWatchableLesson(req.user, parent.lesson);
        await sendComments(req, res, { parent: parent._id, isDeleted: false }, { createdAt: 1 });
    } catch (error) {
        sendError(res, error);
    }
};

// POST /lessons/:id/comments  body: { text, parentId? }
export const addComment = async (req, res) => {
    try {
        const { lesson } = await loadWatchableLesson(req.user, req.params.id);
        const text = cleanText(req.body.text);
        let parent = null;
        if (req.body.parentId) {
            let target = await Comment.findById(assertId(req.body.parentId)).lean();
            if (!target || String(target.lesson) !== String(lesson._id)) throw new AppError(400, 'Invalid parent comment');
            if (target.parent) target = await Comment.findById(target.parent).lean(); // reply to a reply joins the thread
            if (!target) throw new AppError(400, 'Invalid parent comment');
            parent = target._id;
        }
        const comment = await Comment.create({ lesson: lesson._id, user: req.user._id, parent, text });
        await Promise.all([
            Lesson.updateOne({ _id: lesson._id }, { $inc: { commentsCount: 1 } }),
            parent && Comment.updateOne({ _id: parent }, { $inc: { repliesCount: 1 } }),
        ]);
        res.status(201).json(comment);
    } catch (error) {
        sendError(res, error);
    }
};

// Edit own comment.
export const editComment = async (req, res) => {
    try {
        const { comment } = await loadComment(req);
        if (String(comment.user) !== String(req.user._id)) throw new AppError(403, 'You can edit only your own comment');
        comment.set({ text: cleanText(req.body.text), isEdited: true });
        await comment.save();
        res.json(comment);
    } catch (error) {
        sendError(res, error);
    }
};

// Delete a comment.
export const deleteComment = async (req, res) => {
    try {
        const { comment, manager } = await loadComment(req);
        if (!manager && String(comment.user) !== String(req.user._id)) throw new AppError(403, 'Not allowed');
        // Conditional update so two delete requests reduce the counters only once.
        const result = await Comment.updateOne({ _id: comment._id, isDeleted: false }, { $set: { isDeleted: true, isPinned: false } });
        if (result.modifiedCount) {
            await Promise.all([
                Lesson.updateOne({ _id: comment.lesson }, { $inc: { commentsCount: -1 } }),
                comment.parent && Comment.updateOne({ _id: comment.parent }, { $inc: { repliesCount: -1 } }),
            ]);
        }
        res.json({ message: 'Comment deleted' });
    } catch (error) {
        sendError(res, error);
    }
};

// Pin or unpin a comment.
export const pinComment = async (req, res) => {
    try {
        const { comment, manager } = await loadComment(req);
        if (!manager) throw new AppError(403, 'Only the content owner can pin');
        if (comment.parent) throw new AppError(400, 'Replies cannot be pinned');
        const updated = await Comment.findByIdAndUpdate(
            comment._id, { $set: { isPinned: req.body?.pinned !== false } }, { new: true },
        ).lean();
        res.json(updated);
    } catch (error) {
        sendError(res, error);
    }
};

// PUT /lessons/:id/progress  body: { positionSeconds }  (send every 20 to 30 seconds and on pause)
export const saveProgress = async (req, res) => {
    try {
        const { lesson } = await loadWatchableLesson(req.user, req.params.id);
        const raw = Number(req.body.positionSeconds);
        if (!Number.isFinite(raw) || raw < 0) throw new AppError(400, 'positionSeconds must be 0 or more');
        if (!lesson.video?.videoId) throw new AppError(400, 'This lecture has no video');
        const positionSeconds = Math.min(Math.floor(raw), lesson.durationSeconds);
        const done = positionSeconds >= lesson.durationSeconds * 0.9;
        await Progress.updateOne(
            { user: req.user._id, lesson: lesson._id },
            {
                $set: { positionSeconds, course: lesson.course, ...(done && { completed: true }) },
            },
            { upsert: true },
        );
        res.status(204).end();
    } catch (error) {
        sendError(res, error);
    }
};

// Unfinished lectures (search, pages).
export const continueWatching = async (req, res) => {
    try {
        const search = req.query.search && searchRegex(req.query.search);
        // Filter hidden items inside the database, so every page is full and the total is correct.
        const isVisible = Object.fromEntries(['lesson', 'course'].flatMap((k) =>
            Object.entries(live()).map(([field, rule]) => [`${k}.${field}`, rule])));
        res.json(await aggregatePage(Progress, [
            { $match: { user: toObjectId(req.user._id), completed: false } },
            { $sort: { updatedAt: -1, _id: -1 } },
            joinOne(Lesson, 'lesson', ['title', 'durationSeconds', 'thumbnail', 'status', 'publishAt', 'isDeleted']),
            joinOne(Course, 'course', ['title', 'thumbnail', 'category', 'status', 'publishAt', 'isDeleted']),
            { $unwind: '$lesson' },
            { $unwind: '$course' },
            { $match: { ...isVisible, ...(search && { 'lesson.title': search }) } },
        ], paging(req.query)));
    } catch (error) {
        sendError(res, error);
    }
};
