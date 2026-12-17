// Utility helpers: training cart.
//
// A cart is a list of purchase targets — whole courses, single lectures, or a
// mix of both. `resolveCart` prices it in a few batched queries and decides per
// item whether it is payable, already covered, or cannot be sold at all. The
// controller then debits the total once and grants every payable item inside
// the same Mongo transaction, so a mixed cart stays all-or-nothing.
import crypto from 'crypto';
import mongoose from 'mongoose';
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { AppError } from './http.js';
import { isFreeCourse, isLive } from './access.js';

export const MAX_CART_ITEMS = 20;

const targetKey = (type, id) => `${type}:${id}`;

// Rupees on the document -> integer paise, or 0 when the price is missing.
const pricePaise = (doc) => {
    const paise = Math.round(Number(doc?.price) * 100);
    return Number.isInteger(paise) && paise > 0 ? paise : 0;
};

const isActive = (purchase) => Boolean(purchase)
    && purchase.status === 'paid'
    && (!purchase.expiresAt || new Date(purchase.expiresAt) > new Date());

/**
 * Read the cart out of a request body. Accepts both shapes and mixes them:
 *
 *   { items: [{ type: "course", id }, { type: "lesson", id }] }
 *   { courseIds: [...], lessonIds: [...] }
 *
 * Duplicate targets are dropped; order is kept for the response.
 */
export const parseCartItems = (body = {}) => {
    const seen = new Set();
    const items = [];

    const push = (type, id, index) => {
        const value = String(id ?? '').trim();
        if (!value) {
            throw new AppError(400, `Cart item ${index} is missing an id`, 'INVALID_CART_ITEM');
        }
        if (!mongoose.isValidObjectId(value)) {
            throw new AppError(400, `Cart item ${index} has an invalid id`, 'INVALID_CART_ITEM');
        }
        const key = targetKey(type, value);
        if (seen.has(key)) return;
        seen.add(key);
        items.push({ type, id: value, index });
    };

    if (body.items !== undefined) {
        if (!Array.isArray(body.items)) {
            throw new AppError(400, 'items must be an array', 'INVALID_CART_ITEM');
        }
        body.items.forEach((item, index) => {
            const type = String(item?.type ?? item?.scope ?? '').toLowerCase();
            if (type !== 'course' && type !== 'lesson') {
                throw new AppError(
                    400,
                    'Each cart item needs type "course" or "lesson"',
                    'INVALID_CART_ITEM',
                );
            }
            push(type, item?.id ?? item?._id, index);
        });
    }

    for (const [field, type] of [['courseIds', 'course'], ['lessonIds', 'lesson']]) {
        if (body[field] === undefined) continue;
        if (!Array.isArray(body[field])) {
            throw new AppError(400, `${field} must be an array`, 'INVALID_CART_ITEM');
        }
        body[field].forEach((id, index) => push(type, id, index));
    }

    if (!items.length) {
        throw new AppError(400, 'Add at least one course or lecture to the cart', 'EMPTY_CART');
    }
    if (items.length > MAX_CART_ITEMS) {
        throw new AppError(
            400,
            `A cart can hold at most ${MAX_CART_ITEMS} items`,
            'CART_TOO_LARGE',
        );
    }
    return items;
};

const item = (type, id, { title = null, price = 0, reason = null, coveredBy = null }) => ({
    type,
    id,
    title,
    pricePaise: price,
    ...(reason && { reason }),
    ...(coveredBy && { coveredBy }),
});

/**
 * Work out what a cart would cost. Returns:
 *
 *   plan       payable items (course + lesson docs, price in rupees and paise)
 *   skipped    no payment needed: already owned, or covered by a course in the cart
 *   invalid    cannot be sold: not found, free, or not sold separately
 *   resolved   one row per cart item, in request order, for the quote response
 *   owned      active purchase rows behind the skipped items
 *   totalPaise sum of plan
 */
export const resolveCart = async (userId, items, options = {}) => {
    const { session = null } = options || {};
    const find = async (query) => (session ? query.session(session) : query).lean();
    const courseIds = items.filter((i) => i.type === 'course').map((i) => i.id);
    const lessonIds = items.filter((i) => i.type === 'lesson').map((i) => i.id);

    const [courses, lessons] = await Promise.all([
        courseIds.length ? find(Course.find({ _id: { $in: courseIds } })) : [],
        lessonIds.length ? find(Lesson.find({ _id: { $in: lessonIds } })) : [],
    ]);

    const courseById = new Map(courses.map((course) => [String(course._id), course]));
    const lessonById = new Map(lessons.map((lesson) => [String(lesson._id), lesson]));

    // A lecture's price rules come from its parent course, which does not have
    // to be in the cart itself.
    const parentIds = [...new Set(lessons.map((lesson) => String(lesson.course)))]
        .filter((id) => !courseById.has(id));
    if (parentIds.length) {
        const parents = await find(Course.find({ _id: { $in: parentIds } }));
        for (const parent of parents) courseById.set(String(parent._id), parent);
    }

    // One query covers every target the cart can touch, including the parent
    // course of each lecture (needed to tell "already owns the course").
    const or = [
        ...[...new Set([...courseIds, ...lessons.map((lesson) => String(lesson.course))])]
            .map((id) => ({ course: id, lesson: null })),
        ...lessonIds.map((id) => ({ lesson: id })),
    ];
    const rows = userId && or.length
        ? await find(Purchase.find({ user: userId, $or: or }))
        : [];
    const rowByTarget = new Map();
    for (const row of rows) {
        rowByTarget.set(
            row.lesson ? targetKey('lesson', row.lesson) : targetKey('course', row.course),
            row,
        );
    }

    const selectedCourses = new Set(courseIds);
    const plan = [];
    const skipped = [];
    const invalid = [];
    const owned = [];

    for (const entry of items) {
        if (entry.type === 'course') {
            const course = courseById.get(entry.id);
            const title = course?.title || null;

            if (!course || !isLive(course)) {
                invalid.push(item('course', entry.id, { title, reason: 'COURSE_NOT_FOUND' }));
                continue;
            }
            if (isFreeCourse(course)) {
                invalid.push(item('course', entry.id, {
                    title, price: pricePaise(course), reason: 'FREE_COURSE',
                }));
                continue;
            }

            const existing = rowByTarget.get(targetKey('course', entry.id));
            if (isActive(existing)) {
                skipped.push(item('course', entry.id, {
                    title, price: pricePaise(course), reason: 'ALREADY_OWNED',
                }));
                owned.push(existing);
                continue;
            }

            const price = Number(course.price);
            const paise = pricePaise(course);
            if (!paise) {
                invalid.push(item('course', entry.id, { title, reason: 'PRICE_MISSING' }));
                continue;
            }

            plan.push({
                type: 'course',
                id: entry.id,
                title,
                course,
                lesson: null,
                price,
                pricePaise: paise,
                existing: existing || null,
            });
            continue;
        }

        const lesson = lessonById.get(entry.id);
        const title = lesson?.title || null;
        if (!lesson || lesson.isDeleted) {
            invalid.push(item('lesson', entry.id, { title, reason: 'LESSON_NOT_FOUND' }));
            continue;
        }

        const course = courseById.get(String(lesson.course));
        if (!course || !isLive(course) || !isLive(lesson)) {
            invalid.push(item('lesson', entry.id, { title, reason: 'LESSON_NOT_FOUND' }));
            continue;
        }

        const lessonRow = rowByTarget.get(targetKey('lesson', entry.id));
        if (isActive(lessonRow)) {
            skipped.push(item('lesson', entry.id, {
                title, price: pricePaise(lesson), reason: 'ALREADY_OWNED',
            }));
            owned.push(lessonRow);
            continue;
        }

        const courseId = String(course._id);
        const courseRow = rowByTarget.get(targetKey('course', courseId));
        if (isActive(courseRow)) {
            skipped.push(item('lesson', entry.id, {
                title, price: pricePaise(lesson), reason: 'COURSE_ALREADY_OWNED', coveredBy: courseId,
            }));
            owned.push(courseRow);
            continue;
        }

        // The course itself is in this cart, so this lecture is free with it.
        if (selectedCourses.has(courseId)) {
            skipped.push(item('lesson', entry.id, {
                title, price: pricePaise(lesson), reason: 'COVERED_BY_COURSE', coveredBy: courseId,
            }));
            continue;
        }

        if (isFreeCourse(course)) {
            invalid.push(item('lesson', entry.id, {
                title, price: pricePaise(lesson), reason: 'FREE_COURSE',
            }));
            continue;
        }
        if (lesson.isFree) {
            invalid.push(item('lesson', entry.id, {
                title, price: pricePaise(lesson), reason: 'FREE_LESSON',
            }));
            continue;
        }

        const price = Number(lesson.price);
        const paise = pricePaise(lesson);
        if (!(price > 0) || !paise) {
            invalid.push(item('lesson', entry.id, { title, reason: 'NOT_SOLD_SEPARATELY' }));
            continue;
        }

        plan.push({
            type: 'lesson',
            id: entry.id,
            title,
            course,
            lesson,
            price,
            pricePaise: paise,
            existing: lessonRow || null,
        });
    }

    // One row per cart item, in the order the client sent them.
    const planMap = new Map(plan.map((row) => [targetKey(row.type, row.id), row]));
    const skipMap = new Map(skipped.map((row) => [targetKey(row.type, row.id), row]));
    const invalidMap = new Map(invalid.map((row) => [targetKey(row.type, row.id), row]));
    const resolved = items.map((entry) => {
        const key = targetKey(entry.type, entry.id);
        const paid = planMap.get(key);
        if (paid) {
            return {
                type: paid.type, id: paid.id, title: paid.title,
                pricePaise: paid.pricePaise, payable: true, reason: null,
            };
        }
        const skip = skipMap.get(key);
        if (skip) {
            return {
                type: skip.type, id: skip.id, title: skip.title,
                pricePaise: skip.pricePaise, payable: false, reason: skip.reason,
                ...(skip.coveredBy && { coveredBy: skip.coveredBy }),
            };
        }
        const bad = invalidMap.get(key);
        return {
            type: entry.type, id: entry.id,
            title: bad?.title || null,
            pricePaise: bad?.pricePaise || 0,
            payable: false,
            reason: bad?.reason || 'NOT_FOUND',
        };
    });

    const totalPaise = plan.reduce((sum, row) => sum + row.pricePaise, 0);

    return { resolved, plan, skipped, invalid, owned, totalPaise };
};

// Stable cart key for wallet idempotency. The price and the previous row state
// are part of the hash, so a re-buy after a refund is a new charge while a
// retry of the same cart replays. A client-supplied key must change with the
// cart contents.
const KEY_PATTERN = /^[A-Za-z0-9:_.-]{8,128}$/;

// Stable fingerprint of the payable plan (targets and prices). Used to tie a
// client retry key to the exact cart it was created for.
export const cartFingerprint = (plan = []) => crypto
    .createHash('sha256')
    .update(plan.map((row) => `${row.type}:${row.id}:${row.pricePaise}`).sort().join('|'))
    .digest('hex');

export const cartIdempotencyKey = (userId, plan, supplied) => {
    if (supplied !== undefined && supplied !== null && supplied !== '') {
        const value = String(supplied).trim();
        if (!KEY_PATTERN.test(value)) {
            throw new AppError(
                400,
                'idempotencyKey must be 8-128 letters, digits, ":", ".", "_" or "-"',
                'INVALID_IDEMPOTENCY_KEY',
            );
        }
        return `training-cart:${value}`;
    }

    const targets = plan
        .map((row) => `${row.type}:${row.id}:${row.pricePaise}:${row.existing
            ? `${row.existing.status}:${new Date(row.existing.updatedAt).getTime()}`
            : 'new'}`)
        .sort()
        .join('|');
    const digest = crypto.createHash('sha256').update(`${userId}|${targets}`).digest('hex');
    return `training-cart:${digest.slice(0, 32)}`;
};
