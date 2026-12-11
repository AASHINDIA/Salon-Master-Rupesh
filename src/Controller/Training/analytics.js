// Controller: request handling for training analytics.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import Provider from '../../Modal/Training/Provider.js';
import User from '../../Modal/Users/User.js';
import { Like, Comment, Progress, Purchase } from '../../Modal/Training/Engagement.js';
import { TrainingLedgerEntry } from '../../models/TrainingLedgerEntry.js';
import { sendError, assertId, toObjectId, paging, searchRegex, aggregatePage, joinOne } from '../../Utils/training/http.js';
import { requireAdmin, loadManagedCourse } from '../../Utils/training/access.js';

const parseDate = (value) => {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
};

// Optional "from" / "to" filter on a creation date.
const dateRange = (query) => {
    const from = parseDate(query.from);
    const to = parseDate(query.to);
    const where = from || to
        ? { createdAt: { ...(from && { $gte: from }), ...(to && { $lte: to }) } }
        : {};
    return { from, to, where };
};

const total = (rows) => rows[0]?.total || 0;

// GET /manage/engagement?from=&to=  -> whole-platform numbers.
export const overview = async (req, res) => {
    try {
        requireAdmin(req.user);
        const { from, to, where } = dateRange(req.query);
        const [providers, courses, publishedCourses, lessons, purchases, purchaseSplit, learners, lessonViews,
            likes, comments, completedLessons, topByViews, topByRevenue] = await Promise.all([
            Provider.countDocuments({ isDeleted: false }),
            Course.countDocuments({ isDeleted: false }),
            // Scheduled courses are published but not visible yet.
            Course.countDocuments({ isDeleted: false, status: 'published', publishAt: { $lte: new Date() } }),
            Lesson.countDocuments({ isDeleted: false }),
            Purchase.aggregate([
                { $match: where },
                { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
            ]),
            // Course bundles and single lectures, counted separately.
            Purchase.aggregate([
                { $match: { status: 'paid', ...where } },
                {
                    $group: {
                        _id: { $cond: [{ $ifNull: ['$lesson', false] }, 'lesson', 'course'] },
                        count: { $sum: 1 },
                        amount: { $sum: '$amount' },
                    },
                },
            ]),
            Purchase.distinct('user', { status: 'paid', ...where }),
            // Lesson views already count each play once; course.views mirrors them.
            Lesson.aggregate([
                { $match: { isDeleted: false } },
                { $group: { _id: null, total: { $sum: '$views' } } },
            ]),
            Like.countDocuments({ targetType: 'lesson', ...where }),
            Comment.countDocuments({ isDeleted: false, ...where }),
            Progress.countDocuments({ completed: true }),
            Course.find({ isDeleted: false }).sort({ views: -1 }).limit(5)
                .select('title category format status price views purchasesCount thumbnail').lean(),
            Purchase.aggregate([
                { $match: { status: 'paid', ...where } },
                { $group: { _id: '$course', revenue: { $sum: '$amount' }, purchases: { $sum: 1 } } },
                { $sort: { revenue: -1 } },
                { $limit: 5 },
                {
                    $lookup: {
                        from: Course.collection.name,
                        localField: '_id',
                        foreignField: '_id',
                        as: 'course',
                        pipeline: [{ $project: { title: 1, category: 1, price: 1, thumbnail: 1 } }],
                    },
                },
                { $unwind: '$course' },
            ]),
        ]);

        const paid = purchases.find((row) => row._id === 'paid');
        const refunded = purchases.find((row) => row._id === 'refunded');
        const courseBuy = purchaseSplit.find((row) => row._id === 'course');
        const lessonBuy = purchaseSplit.find((row) => row._id === 'lesson');
        res.json({
            range: { from, to },
            cards: {
                providers,
                courses,
                publishedCourses,
                lessons,
                purchases: paid?.count || 0,
                refunded: refunded?.count || 0,
                revenue: paid?.amount || 0,
                coursePurchases: courseBuy?.count || 0,
                lessonPurchases: lessonBuy?.count || 0,
                courseRevenue: courseBuy?.amount || 0,
                lessonRevenue: lessonBuy?.amount || 0,
                learners: learners.length,
                views: total(lessonViews),
                likes,
                comments,
                completedLessons,
            },
            topByViews,
            topByRevenue,
        });
    } catch (error) {
        sendError(res, error);
    }
};

// GET /manage/courses/:id/engagement -> numbers for one course.
export const courseEngagement = async (req, res) => {
    try {
        const course = await loadManagedCourse(req, req.params.id);
        const [provider, lessons, purchases, lessonRevenue, learners, progressRows, recentPurchases] = await Promise.all([
            course.provider
                ? Provider.findById(course.provider).select('name type').lean()
                : null,
            Lesson.find({ course: course._id, isDeleted: false })
                .sort({ position: 1 })
                .select('title position status isFree price purchasesCount preview views likesCount commentsCount durationSeconds')
                .lean(),
            Purchase.aggregate([
                { $match: { course: course._id } },
                {
                    $group: {
                        _id: { status: '$status', scope: { $cond: [{ $ifNull: ['$lesson', false] }, 'lesson', 'course'] } },
                        count: { $sum: 1 },
                        amount: { $sum: '$amount' },
                    },
                },
            ]),
            // Per-lecture sales (bought one by one, not through the bundle).
            Purchase.aggregate([
                { $match: { course: course._id, status: 'paid', lesson: { $ne: null } } },
                { $group: { _id: '$lesson', revenue: { $sum: '$amount' }, purchases: { $sum: 1 } } },
            ]),
            Purchase.distinct('user', { course: course._id, status: 'paid' }),
            Progress.aggregate([
                { $match: { course: course._id } },
                {
                    $group: {
                        _id: '$lesson',
                        viewers: { $sum: 1 },
                        completed: { $sum: { $cond: ['$completed', 1, 0] } },
                    },
                },
            ]),
            Purchase.find({ course: course._id })
                .sort({ createdAt: -1 })
                .limit(10)
                .populate('user', 'name email whatsapp_number')
                .populate('lesson', 'title position price')
                .lean(),
        ]);

        const pick = (status, scope) => purchases.find((row) => row._id.status === status && row._id.scope === scope);
        const paidCourse = pick('paid', 'course');
        const paidLesson = pick('paid', 'lesson');
        const refunded = purchases.filter((row) => row._id.status === 'refunded');
        const byLesson = new Map(progressRows.map((row) => [String(row._id), row]));
        const salesByLesson = new Map(lessonRevenue.map((row) => [String(row._id), row]));
        const lessonStats = lessons.map((lesson) => {
            const progress = byLesson.get(String(lesson._id)) || {};
            const sales = salesByLesson.get(String(lesson._id)) || {};
            return {
                ...lesson,
                viewers: progress.viewers || 0,
                completed: progress.completed || 0,
                lessonRevenue: sales.revenue || 0,
                lessonPurchases: sales.purchases || 0,
            };
        });
        const likes = lessons.reduce((sum, lesson) => sum + (lesson.likesCount || 0), 0);
        const comments = lessons.reduce((sum, lesson) => sum + (lesson.commentsCount || 0), 0);
        const completed = progressRows.reduce((sum, row) => sum + (row.completed || 0), 0);
        const expected = learners.length * lessons.length;
        const courseRevenue = paidCourse?.amount || 0;
        const lectureRevenue = paidLesson?.amount || 0;

        res.json({
            course: {
                _id: course._id,
                title: course.title,
                category: course.category,
                format: course.format,
                status: course.status,
                price: course.price,
                currency: course.currency,
                views: course.views,
                purchasesCount: course.purchasesCount,
                thumbnail: course.thumbnail,
            },
            provider,
            totals: {
                views: course.views,
                purchases: (paidCourse?.count || 0) + (paidLesson?.count || 0),
                refunded: refunded.reduce((sum, row) => sum + (row.count || 0), 0),
                revenue: courseRevenue + lectureRevenue,
                coursePurchases: paidCourse?.count || 0,
                lessonPurchases: paidLesson?.count || 0,
                courseRevenue,
                lessonRevenue: lectureRevenue,
                learners: learners.length,
                likes,
                comments,
                completedLessons: completed,
                lessons: lessons.length,
                completionRate: expected ? Math.round((completed / expected) * 100) : 0,
            },
            lessons: lessonStats,
            recentPurchases,
        });
    } catch (error) {
        sendError(res, error);
    }
};

// GET /manage/purchases?status=&courseId=&search=&page=
export const listPurchases = async (req, res) => {
    try {
        requireAdmin(req.user);
        const filter = {};
        if (['paid', 'refunded'].includes(req.query.status)) filter.status = req.query.status;
        if (req.query.courseId) filter.course = toObjectId(assertId(req.query.courseId));
        if (req.query.scope === 'lesson') filter.lesson = { $ne: null };
        if (req.query.scope === 'course') filter.lesson = null;
        if (req.query.search) {
            const pattern = searchRegex(req.query.search);
            filter.user = {
                $in: await User.find({
                    $or: [{ name: pattern }, { email: pattern }, { whatsapp_number: pattern }],
                }).distinct('_id'),
            };
        }
        res.json(await aggregatePage(Purchase, [
            { $match: filter },
            { $sort: { createdAt: -1, _id: -1 } },
            joinOne(Course, 'course', ['title', 'category', 'price', 'thumbnail']),
            joinOne(Lesson, 'lesson', ['title', 'position', 'price']),
            joinOne(User, 'user', ['name', 'email', 'whatsapp_number']),
            { $unwind: { path: '$course', preserveNullAndEmptyArrays: true } },
            { $unwind: { path: '$lesson', preserveNullAndEmptyArrays: true } },
            { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
            // Old rows have no scope; a lesson ref means it was a lecture buy.
            { $addFields: { scope: { $cond: [{ $ifNull: ['$lesson', false] }, 'lesson', 'course'] } } },
            // Where the money came from (wallet / razorpay / admin grant).
            {
                $lookup: {
                    from: TrainingLedgerEntry.collection.name,
                    let: { purchaseId: '$_id' },
                    pipeline: [
                        { $match: { $expr: { $and: [{ $eq: ['$purchase', '$$purchaseId'] }, { $eq: ['$entryType', 'PURCHASE'] }] } } },
                        { $project: { _id: 0, source: 1, paymentId: 1, walletTxnId: 1 } },
                        { $limit: 1 },
                    ],
                    as: 'ledger',
                },
            },
            { $unwind: { path: '$ledger', preserveNullAndEmptyArrays: true } },
            { $addFields: { source: { $ifNull: ['$ledger.source', 'ADMIN'] }, paymentId: '$ledger.paymentId' } },
            { $project: { ledger: 0 } },
        ], paging(req.query, 20)));
    } catch (error) {
        sendError(res, error);
    }
};
