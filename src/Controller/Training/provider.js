// Controller: request handling for provider.
import Provider from '../../Modal/Training/Provider.js';
import Course from '../../Modal/Training/Course.js';
import { sendError, AppError, assertId, paging, pageResult, paginate, searchRegex, pick } from '../../Utils/training/http.js';
import { cached, bustCache } from '../../Utils/training/cache.js';
import { isAdmin, requireAdmin, canManageProvider, live } from '../../Utils/training/access.js';

const PROFILE = ['name', 'headline', 'bio', 'profileImage', 'coverImage', 'gallery', 'experienceYears',
    'specialties', 'achievements', 'website', 'socialLinks'];
const ADMIN_ONLY = ['type', 'ownerUser', 'sortOrder', 'isActive'];
const visible = { isDeleted: false, isActive: true };

// Unique URL name for a profile.
const makeSlug = (name) =>
    `${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'profile'}-${Date.now().toString(36)}`;

// GET /providers?type=master|company
export const listProviders = async (req, res) => {
    try {
        const p = paging(req.query);
        const type = req.query.type === 'company' ? 'company' : 'master';
        const search = req.query.search ? String(req.query.search) : '';
        const filter = { ...visible, type, ...(search && { name: searchRegex(search) }) };
        res.json(await cached(`providers:${JSON.stringify([type, search, p])}`, async () => {
            const [items, total] = await Promise.all([
                Provider.find(filter).select('name slug headline profileImage experienceYears specialties')
                    .sort({ sortOrder: 1, name: 1 }).skip(p.skip).limit(p.limit).lean(),
                Provider.countDocuments(filter),
            ]);
            return pageResult(items, total, p);
        }));
    } catch (error) {
        sendError(res, error);
    }
};

// GET /providers/:idOrSlug  -> profile plus short lectures and lesson-wise courses
export const getProvider = async (req, res) => {
    try {
        const key = String(req.params.idOrSlug);
        const match = /^[a-f0-9]{24}$/i.test(key) ? { _id: key } : { slug: key };
        const p = paging(req.query);
        const search = String(req.query.search || '');
        const format = ['single', 'series'].includes(req.query.format) ? req.query.format : null;
        const data = await cached(`provider:${JSON.stringify([key, search, format, p])}`, async () => {
            const provider = await Provider.findOne({ ...match, ...visible }).select('-ownerUser').lean();
            if (!provider) return null;
            const filter = {
                provider: provider._id, ...live(),
                ...(format && { format }),
                ...(search && { title: searchRegex(search) }),
            };
            const courses = await paginate(Course, filter, p, { sort: { publishAt: -1 }, select: '-createdBy -legacyId' });
            return { provider, courses };
        });
        if (!data) throw new AppError(404, 'Profile not found');
        res.json(data);
    } catch (error) {
        sendError(res, error);
    }
};

// Admin/owner profile list.
export const manageProviders = async (req, res) => {
    try {
        const filter = {
            isDeleted: req.query.deleted === 'true',
            ...(!isAdmin(req.user) && { ownerUser: req.user._id }),
            ...(req.query.search && { name: searchRegex(req.query.search) }),
            ...(['master', 'company'].includes(req.query.type) && { type: req.query.type }),
        };
        res.json(await paginate(Provider, filter, paging(req.query), { sort: { createdAt: -1 } }));
    } catch (error) {
        sendError(res, error);
    }
};

// Create a profile.
export const createProvider = async (req, res) => {
    try {
        requireAdmin(req.user);
        const data = pick(req.body, [...PROFILE, ...ADMIN_ONLY]);
        if (!data.name) throw new AppError(400, 'name is required');
        const provider = await Provider.create({ ...data, slug: makeSlug(data.name) });
        await bustCache();
        res.status(201).json(provider);
    } catch (error) {
        sendError(res, error);
    }
};

// Load a profile the user may manage.
const loadManaged = async (req) => {
    const provider = await Provider.findById(assertId(req.params.id));
    if (!provider) throw new AppError(404, 'Profile not found');
    if (!canManageProvider(req.user, provider)) throw new AppError(403, 'Not allowed');
    return provider;
};

// Edit a profile.
export const updateProvider = async (req, res) => {
    try {
        const provider = await loadManaged(req);
        const data = pick(req.body, isAdmin(req.user) ? [...PROFILE, ...ADMIN_ONLY] : PROFILE);
        if (data.type && data.type !== provider.type && await Course.exists({ provider: provider._id })) {
            throw new AppError(409, 'Cannot change type: this profile already has courses');
        }
        provider.set(data);
        await provider.save();
        await bustCache();
        res.json(provider);
    } catch (error) {
        sendError(res, error);
    }
};

// Soft delete hides the profile and all its courses. Restore brings them back.
const setDeleted = (isDeleted) => async (req, res) => {
    try {
        requireAdmin(req.user);
        const provider = await loadManaged(req);
        provider.isDeleted = isDeleted;
        await provider.save();
        await bustCache();
        res.json({ message: isDeleted ? 'Profile deleted' : 'Profile restored' });
    } catch (error) {
        sendError(res, error);
    }
};
// Soft delete a profile.
export const deleteProvider = setDeleted(true);
// Restore a profile.
export const restoreProvider = setDeleted(false);
