// API routes: training.routes.
import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { protect } from '../../Middlewares/authMiddleware/auth.js';
import { uploadToCloudinary } from '../../Utils/imageUpload.js';
import * as providers from '../../Controller/Training/provider.js';
import * as courses from '../../Controller/Training/course.js';
import * as lessons from '../../Controller/Training/lesson.js';
import * as social from '../../Controller/Training/engagement.js';
import * as analytics from '../../Controller/Training/analytics.js';
import * as purchases from '../../Controller/Training/purchase.js';
import { handle, AppError } from '../../Utils/training/http.js';
import { requireAdmin, loadManagedCourse } from '../../Utils/training/access.js';
import { grantAccess } from '../../Utils/training/purchase.js';
import { createBunnyVideo, deleteBunnyVideo, uploadBunnyFile, waitForBunnyVideo, bunnyThumbnail } from '../../Utils/training/bunny.js';
import { refundTrainingPurchase } from '../../services/trainingPayments.js';

import { errorHandler } from '../../Utils/training/errors.js';

const router = express.Router();

// Guard against a request without a body.
router.use((req, res, next) => { req.body ??= {}; next(); });

// Public pages still need to know the user (to show unlocked lessons).
// protect() only reads the "Authorization: Bearer" header, so a cookie alone must not
// trigger it (that would turn a public page into a 401).
const optionalAuth = (req, res, next) =>
    (req.headers.authorization?.startsWith('Bearer') ? protect(req, res, next) : next());

const writeLimit = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => String(req.user._id),
});

// Thumbnails and covers stay in the same Cloudinary folder as the old video system.
const THUMBNAIL_FOLDER = 'training-thumbnails';
const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => (String(file.mimetype).startsWith('image/')
        ? cb(null, true)
        : cb(new AppError(400, 'Only image files are allowed'))),
});

// ---- public ----
router.get('/providers', providers.listProviders);
// One profile with its courses.
router.get('/providers/:idOrSlug', providers.getProvider);
// Public course list: filter, search, sort, pages.
router.get('/courses', courses.listCourses);
// One course with its lessons (search, pages).
router.get('/courses/:id', optionalAuth, courses.getCourse);
// Give player and meet link after access check.
router.get('/lessons/:id/play', optionalAuth, lessons.playLesson);
// Free preview clip: no login and no purchase needed.
router.get('/lessons/:id/preview', optionalAuth, lessons.previewLesson);
// Comments of a lesson (search, pages).
router.get('/lessons/:id/comments', optionalAuth, social.listComments);
// Replies of a comment.
router.get('/comments/:id/replies', optionalAuth, social.listReplies);

// ---- logged in user ----
router.put('/lessons/:id/like', protect, writeLimit, social.likeLesson(true));
// Like / unlike a lesson.
router.delete('/lessons/:id/like', protect, writeLimit, social.likeLesson(false));
// Add a comment or reply.
router.post('/lessons/:id/comments', protect, writeLimit, social.addComment);
// Save watch position.
router.put('/lessons/:id/progress', protect, social.saveProgress);
// Edit own comment.
router.patch('/comments/:id', protect, writeLimit, social.editComment);
// Delete a comment.
router.delete('/comments/:id', protect, writeLimit, social.deleteComment);
// Like / unlike a comment.
router.put('/comments/:id/like', protect, writeLimit, social.likeComment(true));
// Like / unlike a comment.
router.delete('/comments/:id/like', protect, writeLimit, social.likeComment(false));
// Pin or unpin a comment.
router.put('/comments/:id/pin', protect, social.pinComment);
// Unfinished lectures (search, pages).
router.get('/me/continue-watching', protect, social.continueWatching);
// Bought courses (search, pages).
router.get('/me/purchases', protect, lessons.myPurchases);

// ---- buying a paid course with wallet money ----
// Atomic: the wallet debit and the purchase commit together.
router.post('/courses/:id/purchase/wallet', protect, writeLimit, purchases.buyWithWallet);
// Buy one lecture without buying the whole course.
router.post('/lessons/:id/purchase/wallet', protect, writeLimit, purchases.buyLessonWithWallet);
// Price a mixed cart of courses and lectures. Moves no money.
router.post('/purchase/quote', protect, purchases.quoteCart);
// Buy every payable item in a mixed cart with one atomic wallet debit.
router.post('/purchase/wallet', protect, writeLimit, purchases.buyCartWithWallet);
// Create a hybrid checkout: wallet part is held, Razorpay order is created
// for the remaining `gatewayPaise` only. Wallet-only carts need no order.
router.post('/purchase/order', protect, writeLimit, purchases.createPurchaseOrder);
// Verify the Razorpay checkout signature and settle the order atomically.
router.post('/purchase/order/:id/verify', protect, writeLimit, purchases.verifyPurchasePayment);
// One call after a failed/dismissed checkout: release the wallet hold, mark
// the order FAILED and return the restored wallet balance.
router.post('/purchase/order/:id/fail', protect, writeLimit, purchases.failPurchasePayment);
// Poll an order's status (purchases included once paid).
router.get('/purchase/order/:id', protect, purchases.getPurchaseOrder);
// Cancel an unpaid order and release its wallet hold immediately.
router.post('/purchase/order/:id/cancel', protect, writeLimit, purchases.cancelPurchaseOrder);

// ---- management (each controller checks ownership) ----
router.get('/manage/providers', protect, providers.manageProviders);
// Create a profile.
router.post('/providers', protect, providers.createProvider);
// Edit a profile.
router.put('/providers/:id', protect, providers.updateProvider);
// Soft delete a profile.
router.delete('/providers/:id', protect, providers.deleteProvider);
// Restore a profile.
router.put('/providers/:id/restore', protect, providers.restoreProvider);

// Upload a course/lesson/provider image; send multipart field "image" and an
// optional "kind" so covers and thumbnails keep the right size.
// Returns the URL to save in provider.profileImage / coverImage, course.thumbnail
// or lesson.thumbnail.
const IMAGE_KINDS = {
    'provider-photo': { width: 800, height: 800, crop: 'limit' },
    'provider-cover': { width: 1600, height: 600, crop: 'limit' },
    'course-thumbnail': { width: 1280, height: 720, crop: 'limit' },
    'lesson-thumbnail': { width: 1280, height: 720, crop: 'limit' },
};
const DEFAULT_IMAGE = { width: 800, height: 800, crop: 'limit' };

router.post('/upload/thumbnail', protect, imageUpload.single('image'), handle(async (req, res) => {
    if (!req.file) throw new AppError(400, 'Send an image file in the "image" field');
    const box = IMAGE_KINDS[req.body?.kind] || DEFAULT_IMAGE;
    const uploaded = await uploadToCloudinary(req.file.buffer, THUMBNAIL_FOLDER, {
        ...box,
        format: 'webp',
    });
    res.status(201).json({ url: uploaded.secure_url, publicId: uploaded.public_id });
}));

// Videos are streamed to Bunny from a temp file; never kept on this server.
const VIDEO_LIMIT = 512 * 1024 * 1024;
const videoUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, os.tmpdir()),
        filename: (req, file, cb) => cb(
            null,
            `training-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname || '') || '.mp4'}`,
        ),
    }),
    limits: { fileSize: VIDEO_LIMIT, files: 1 },
    fileFilter: (req, file, cb) => {
        const isVideo = String(file.mimetype).startsWith('video/')
            || /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.originalname || '');
        return isVideo ? cb(null, true) : cb(new AppError(400, 'Only video files are allowed'));
    },
});

// Upload a lecture to Bunny Stream. Multipart fields:
//   video    (file, required)
//   courseId (required; checked against the normal ownership rules)
//   title    (optional)
// Paid lectures must be hosted on Bunny (YouTube is blocked by the lesson rules).
// Returns { provider: "bunny", videoId, durationSeconds, status, ready, thumbnail }.
router.post('/upload/video', protect, writeLimit, videoUpload.single('video'), handle(async (req, res) => {
    if (!req.file) throw new AppError(400, 'Send a video file in the "video" field');
    const tempFile = req.file.path;
    let created = null;
    try {
        const course = await loadManagedCourse(req, req.body?.courseId);
        if (course.isDeleted) throw new AppError(409, 'Restore the course first');

        created = await createBunnyVideo(req.body?.title || req.file.originalname || course.title);
        if (!created?.guid) throw new AppError(502, 'Bunny did not return a video id', 'BUNNY_API_ERROR');

        await uploadBunnyFile(created.guid, tempFile);
        // Encoding may take longer than this request; `ready: false` tells the
        // admin the lecture is uploaded but still processing.
        const video = await waitForBunnyVideo(created.guid);

        res.status(201).json({
            provider: 'bunny',
            videoId: created.guid,
            durationSeconds: Number(video?.length) || null,
            status: Number.isFinite(Number(video?.status)) ? Number(video.status) : null,
            ready: Number(video?.status) >= 4,
            thumbnail: bunnyThumbnail(created.guid, video),
        });
    } catch (error) {
        // Do not leave an empty video behind when the upload failed.
        if (created?.guid) await deleteBunnyVideo(created.guid).catch(() => {});
        throw error;
    } finally {
        await fs.promises.unlink(tempFile).catch(() => {});
    }
}));

// Admin/owner course list.
router.get('/manage/courses', protect, courses.manageCourses);
// Admin/owner view of one course.
router.get('/manage/courses/:id', protect, courses.manageCourse);
// Create a course.
router.post('/courses', protect, courses.createCourse);
// Edit a course.
router.put('/courses/:id', protect, courses.updateCourse);
// Soft delete a course.
router.delete('/courses/:id', protect, courses.deleteCourse);
// Restore a course.
router.put('/courses/:id/restore', protect, courses.restoreCourse);
// Permanent delete (super admin).
router.delete('/courses/:id/permanent', protect, courses.destroyCourse);
// Publish now or schedule.
router.put('/courses/:id/publish', protect, courses.publishCourse);
// Move back to draft.
router.put('/courses/:id/unpublish', protect, courses.unpublishCourse);

// Add a lecture (video, meet link or both).
router.post('/courses/:courseId/lessons', protect, lessons.addLesson);
// Change lecture order.
router.put('/courses/:courseId/lessons/reorder', protect, lessons.reorderLessons);
// Edit a lecture.
router.put('/lessons/:id', protect, lessons.updateLesson);
// Soft delete a lecture.
router.delete('/lessons/:id', protect, lessons.deleteLesson);
// Restore a lecture.
router.put('/lessons/:id/restore', protect, lessons.restoreLesson);
// Publish or schedule a lecture.
router.put('/lessons/:id/publish', protect, lessons.publishLesson);
// Hide a lecture.
router.put('/lessons/:id/unpublish', protect, lessons.unpublishLesson);

// ---- super admin: engagement dashboards ----
// Platform overview (revenue, learners, views, top courses).
router.get('/manage/engagement', protect, analytics.overview);
// One course with its lesson stats and recent purchases.
router.get('/manage/courses/:id/engagement', protect, analytics.courseEngagement);
// Purchase list for revenue and refunds.
router.get('/manage/purchases', protect, analytics.listPurchases);

// ---- super admin: manual grant and refund ----
router.post('/admin/purchases', protect, handle(async (req, res) => {
    requireAdmin(req.user);
    const { userId, courseId, lessonId, paymentId, amount, expiresAt } = req.body;
    res.status(201).json(await grantAccess({
        userId, courseId, lessonId, paymentId, amount, expiresAt,
        source: 'ADMIN', createdBy: req.user._id,
    }));
}));
router.put('/admin/purchases/:id/refund', protect, handle(async (req, res) => {
    requireAdmin(req.user);
    // Refund status, wallet credit, refund intent and ledger row commit
    // together. Any gateway part is refunded through Razorpay after commit.
    const purchase = await refundTrainingPurchase({
        purchaseId: req.params.id,
        createdBy: req.user._id,
    });
    res.json(purchase);
}));

// Catches errors from the middlewares above.
router.use(errorHandler);

export default router;
