// Utility helpers: http.
import mongoose from 'mongoose';

// Error with HTTP status. `details` is optional extra context for the client
// (for example the cart items that could not be bought).
export class AppError extends Error {
    constructor(status, message, code, details) {
        super(message);
        this.status = status;
        this.code = code;
        if (details !== undefined) this.details = details;
    }
}

// Turns any error into a safe response. Used in every catch block.
export const sendError = (res, e) => {
    if (e instanceof AppError) {
        return res.status(e.status).json({
            message: e.message,
            code: e.code,
            ...(e.details !== undefined && { details: e.details }),
        });
    }
    // Errors from shared services (e.g. TransactionTimeoutError with
    // status: 503, code: 'TRANSACTION_TIMEOUT') carry an explicit HTTP status.
    const explicitStatus = Number.isInteger(e?.status) ? e.status : e?.statusCode;
    if (Number.isInteger(explicitStatus) && explicitStatus >= 400 && explicitStatus <= 599
        && typeof e?.code === 'string') {
        return res.status(explicitStatus).json({
            message: e.message || 'Request failed',
            code: e.code,
        });
    }
    if (e.name === 'ValidationError' || e.name === 'CastError') return res.status(400).json({ message: e.message });
    if (e.code === 11000) return res.status(409).json({ message: 'Already exists' });
    console.error(e);
    return res.status(500).json({ message: 'Server error' }); // never leak internals
};

// Small wrapper for the inline handlers in the routes file.
export const handle = (fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (e) {
        sendError(res, e);
    }
};

// aggregate() does not convert string ids by itself, so convert here.
export const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

// Validate a MongoDB id.
export const assertId = (id) => {
    if (!mongoose.isValidObjectId(id)) throw new AppError(400, 'Invalid id');
    return id;
};

// Read page and limit.
export const paging = (query, size = 10) => {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || size));
    return { page, limit, skip: (page - 1) * limit };
};

// Common list response.
export const pageResult = (items, total, { page, limit }) => ({
    items, page, total, totalPages: Math.ceil(total / limit),
});

// Escape user text before using it in a regex (prevents slow or broken searches).
export const searchRegex = (text) =>
    new RegExp(String(text).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

// Only copy allowed fields, so a client cannot set views, createdBy and so on.
export const pick = (source = {}, keys) =>
    Object.fromEntries(keys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));

// One page of a find() query. Items and total run in parallel.
export const paginate = async (Model, filter, p, { sort, select, populate } = {}) => {
    const query = Model.find(filter).sort(sort).skip(p.skip).limit(p.limit).lean();
    if (select) query.select(select);
    if (populate) query.populate(...populate);
    const [items, total] = await Promise.all([query, Model.countDocuments(filter)]);
    return pageResult(items, total, p);
};

// One page of an aggregation, with the total, in a single database call.
export const aggregatePage = async (Model, stages, p) => {
    const [out] = await Model.aggregate([
        ...stages,
        { $facet: { items: [{ $skip: p.skip }, { $limit: p.limit }], count: [{ $count: 'n' }] } },
    ]);
    return pageResult(out.items, out.count[0]?.n || 0, p);
};

// $lookup that returns only the needed fields of the joined document.
export const joinOne = (Model, field, fields) => ({
    $lookup: {
        from: Model.collection.name, localField: field, foreignField: '_id', as: field,
        pipeline: [{ $project: Object.fromEntries(fields.map((f) => [f, 1])) }],
    },
});
