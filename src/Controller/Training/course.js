// Controller: request handling for course.
import Provider from '../../Modal/Training/Provider.js';
import Course, { CATEGORIES, FORMATS } from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase, Progress, Like, Comment, View } from '../../Modal/Training/Engagement.js';
import { sendError, AppError, assertId, paging, pageResult, paginate, searchRegex, pick } from '../../Utils/training/http.js';
import { cached, bustCache } from '../../Utils/training/cache.js';
import {
    isAdmin, canManageProvider, loadManagedCourse, live, isLive,
    providerVisible, hasPurchased, isFreeCourse,
} from '../../Utils/training/access.js';

const EDITABLE = ['title', 'description', 'thumbnail', 'tags', 'language', 'price'];
const SORTS = { newest: { publishAt: -1, _id: -1 }, popular: { views: -1, _id: -1 } };

// GET /courses?category=free&format=series&provider=id&search=&sort=popular
export const listCourses = async (req, res) => {
    try {
        const p = paging(req.query);
        const { category, format, provider, search } = req.query;
        const filter = live();
        if (CATEGORIES.includes(category)) filter.category = category;
        if (FORMATS.includes(format)) filter.format = format;
        if (provider) filter.provider = assertId(provider);
        if (search) filter.$or = [{ title: searchRegex(search) }, { tags: searchRegex(search) }];
        const sort = req.query.sort === 'popular' ? 'popular' : 'newest';

        const key = JSON.stringify([category, format, provider, search, sort, p]);
        res.json(await cached(`courses:${key}`, async () => {
            const hidden = await Provider.find({ $or: [{ isDeleted: true }, { isActive: false }] }).distinct('_id');
            const where = hidden.length ? { $and: [filter, { provider: { $nin: hidden } }] } : filter;
            const [items, total] = await Promise.all([
                Course.find(where).select('-createdBy -legacyId').sort(SORTS[sort]).skip(p.skip).limit(p.limit).lean(),
                Course.countDocuments(where),
            ]);
            return pageResult(items, total, p);
        }));
    } catch (error) {
        sendError(res, error);
    }
};

// GET /courses/:id -> lesson list. Video ids are never sent here.
export const getCourse = async (req, res) => {
    try {
        const id = assertId(req.params.id);
        const p = paging(req.query, 50);
        const search = String(req.query.search || '');
        const data = await cached(`course:${JSON.stringify([id, search, p])}`, async () => {
            const course = await Course.findById(id).select('-legacyId').lean();
            if (!course || !isLive(course) || !(await providerVisible(course.provider))) return null;
            const [provider, lessons] = await Promise.all([
                course.provider && Provider.findById(course.provider).select('name slug type profileImage headline').lean(),
                paginate(Lesson, { course: id, ...live(), ...(search && { title: searchRegex(search) }) }, p,
                    { sort: { position: 1, createdAt: 1 } }),
            ]);
            delete course.createdBy;
            const { items, ...lessonsPage } = lessons;
            // Never expose video ids or meet links here, only what exists.
            const safe = items.map(({ video, preview, meetLink, ...l }) => (
                {
                    ...l,
                    hasVideo: Boolean(video?.videoId),
                    hasPreview: Boolean(preview?.videoId),
                    previewProvider: preview?.provider || null,
                    hasMeet: Boolean(meetLink),
                }));
            return { course, provider: provider || null, lessons: safe, lessonsPage };
        });
        if (!data) throw new AppError(404, 'Course not found');

        // Independent reads run together. Progress is read only for the lessons on this page.
        const [purchased, lessonPurchases, progress] = await Promise.all([
            hasPurchased(req.user, id),
            req.user
                ? Purchase.find({
                    user: req.user._id,
                    course: id,
                    lesson: { $ne: null },
                    status: 'paid',
                    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
                }).select('lesson').lean()
                : [],
            req.user
                ? Progress.find({ user: req.user._id, lesson: { $in: data.lessons.map((l) => l._id) } })
                    .select('lesson positionSeconds completed').lean()
                : [],
        ]);
        const ownedLessons = new Set(lessonPurchases.map((x) => String(x.lesson)));
        const byLesson = new Map(progress.map((x) => [String(x.lesson), x]));
        res.json({
            ...data,
            purchased,
            lessons: data.lessons.map((l) => {
                const owned = ownedLessons.has(String(l._id));
                return {
                    ...l,
                    purchased: purchased || owned,
                    locked: !isFreeCourse(data.course) && !l.isFree && !purchased && !owned,
                    progress: byLesson.get(String(l._id)) || null,
                };
            }),
        });
    } catch (error) {
        sendError(res, error);
    }
};

// Admin/owner course list.
export const manageCourses = async (req, res) => {
    try {
        const p = paging(req.query);
        const filter = { isDeleted: req.query.deleted === 'true' };
        if (!isAdmin(req.user)) {
            filter.provider = { $in: await Provider.find({ ownerUser: req.user._id, isDeleted: false }).distinct('_id') };
        }
        if (CATEGORIES.includes(req.query.category)) filter.category = req.query.category;
        // $and keeps the owner restriction above, so nobody can read another provider.
        if (req.query.provider) filter.$and = [{ provider: assertId(req.query.provider) }];
        if (req.query.search) filter.title = searchRegex(req.query.search);
        // The provider name is shown in the admin course list.
        res.json(await paginate(Course, filter, p, {
            sort: { createdAt: -1 }, populate: ['provider', 'name type'],
        }));
    } catch (error) {
        sendError(res, error);
    }
};

// Admin/owner view of one course.
export const manageCourse = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.id);
        await course.populate('provider', 'name type');
        const filter = { course: course._id, ...(req.query.search && { title: searchRegex(req.query.search) }) };
        const [lessons, pricingRows] = await Promise.all([
            paginate(Lesson, filter, paging(req.query, 50), { sort: { position: 1, createdAt: 1 } }),
            // Pricing summary: what all lectures would cost if bought one by one.
            Lesson.aggregate([
                { $match: { course: course._id, isDeleted: false } },
                {
                    $group: {
                        _id: null,
                        lessonsTotal: { $sum: '$price' },
                        soldSeparately: { $sum: { $cond: [{ $gt: ['$price', 0] }, 1, 0] } },
                    },
                },
            ]),
        ]);
        const pricing = pricingRows[0] || { lessonsTotal: 0, soldSeparately: 0 };
        res.json({ course, lessons, pricing });
    } catch (error) {
        sendError(res, error);
    }
};

// Create a course.
export const createCourse = async (req, res) => {
    try {
        const { category, format } = req.body;
        if (!CATEGORIES.includes(category)) throw new AppError(400, `category: ${CATEGORIES.join(', ')}`);
        if (!FORMATS.includes(format)) throw new AppError(400, `format: ${FORMATS.join(', ')}`);

        let provider = null;
        if (category === 'free') {
            if (!isAdmin(req.user)) throw new AppError(403, 'Only super admin can add free section videos');
        } else {
            provider = await Provider.findOne({ _id: assertId(req.body.provider), isDeleted: false });
            const wanted = category === 'masterclass' ? 'master' : 'company';
            if (!provider || provider.type !== wanted) throw new AppError(400, `${category} needs a ${wanted} profile`);
            if (!canManageProvider(req.user, provider)) throw new AppError(403, 'Not allowed');
        }

        const data = pick(req.body, EDITABLE);
        if (category === 'free') data.price = 0;
        const course = await Course.create({
            ...data, category, format, provider: provider?._id || null, createdBy: req.user._id,
        });
        await bustCache();
        res.status(201).json(course);
    } catch (error) {
        sendError(res, error);
    }
};

// Edit a course.
export const updateCourse = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.id);
        const data = pick(req.body, EDITABLE);
        if (data.price !== undefined) {
            data.price = Number(data.price);
            if (course.category === 'free' && data.price !== 0) throw new AppError(400, 'Free section price must be 0');
            // Price 0 makes every lecture free automatically (see isFreeCourse),
            // so lowering the price never needs a separate "mark all free" step.
        }
        course.set(data);
        await course.save();
        await bustCache();
        res.json(course);
    } catch (error) {
        sendError(res, error);
    }
};

// PUT /courses/:id/publish  body: { publishAt?: ISO date }  (future date = schedule)
export const publishCourse = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.id);
        if (course.isDeleted) throw new AppError(409, 'Restore the course first');
        const publishAt = req.body?.publishAt ? new Date(req.body.publishAt) : new Date();
        if (Number.isNaN(publishAt.getTime())) throw new AppError(400, 'Invalid publishAt');
        const visibleThen = await Lesson.exists({
            course: course._id, isDeleted: false, status: 'published', publishAt: { $lte: publishAt },
        });
        if (!visibleThen) throw new AppError(409, 'Publish a lesson that is live on or before the course date');
        course.set({ status: 'published', publishAt });
        await course.save();
        await bustCache();
        res.json(course);
    } catch (error) {
        sendError(res, error);
    }
};

// Move back to draft.
export const unpublishCourse = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.id);
        const updated = await Course.findByIdAndUpdate(
            course._id, { $set: { status: 'draft', publishAt: null } }, { new: true },
        ).lean();
        await bustCache();
        res.json(updated);
    } catch (error) {
        sendError(res, error);
    }
};

// updateOne: an old record with a missing field can still be deleted.
const setDeleted = (isDeleted) => async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.id);
        if (!isDeleted && course.deletedByAdmin && !isAdmin(req.user)) throw new AppError(403, 'Removed by super admin');
        const deletedByAdmin = isDeleted && (isAdmin(req.user) || course.deletedByAdmin);
        await Course.updateOne({ _id: course._id }, { $set: { isDeleted, deletedByAdmin } });
        await bustCache();
        res.json({ message: isDeleted ? 'Course deleted' : 'Course restored' });
    } catch (error) {
        sendError(res, error);
    }
};
// Soft delete a course.
export const deleteCourse = setDeleted(true);
// Restore a course.
export const restoreCourse = setDeleted(false);

// Permanent delete (super admin).
export const destroyCourse = async (req, res) => {
    try {
        if (!isAdmin(req.user)) throw new AppError(403, 'Super admin only');
        const course = await loadManagedCourse(req, req.params.id);
        if (!course.isDeleted) throw new AppError(409, 'Soft delete it first');
        if (await Purchase.exists({ course: course._id })) {
            throw new AppError(409, 'This course has purchases, so it cannot be permanently deleted');
        }
        const lessonIds = await Lesson.find({ course: course._id }).distinct('_id');
        const commentIds = await Comment.find({ lesson: { $in: lessonIds } }).distinct('_id');
        await Promise.all([
            Like.deleteMany({ target: { $in: [...lessonIds, ...commentIds] } }),
            Comment.deleteMany({ lesson: { $in: lessonIds } }),
            Progress.deleteMany({ course: course._id }),
            View.deleteMany({ lesson: { $in: lessonIds } }),
            Lesson.deleteMany({ course: course._id }),
        ]);
        await course.deleteOne(); // last, so a failed run can simply be repeated
        await bustCache();
        res.json({ message: 'Course permanently deleted' });
    } catch (error) {
        sendError(res, error);
    }
};

