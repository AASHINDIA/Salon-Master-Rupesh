import mongoose from 'mongoose';
import Salon from '../../Modal/Salon/Salon.js';
import SuppressionList from '../../Modal/Suppression/SuppressionList.js';
import {
  createListing,
  findDuplicates,
  normalizePhone,
  normalizeName,
  phoneVariants,
  isSuppressed,
  addToSuppression,
  scoreDataQuality,
} from '../../services/listingCreateService.js';
import { uploadToCloudinary } from '../../Utils/imageUpload.js';

const phoneSourceFor = (sourceType) =>
  ({
    ADMIN_ENTERED: 'OWNER',
    IMPORTED_DIRECTORY: 'IMPORT',
    PARTNER_FEED: 'IMPORT',
    FIELD_AGENT: 'FIELD_AGENT',
    CUSTOMER_SUBMITTED: 'CUSTOMER',
    OWNER_PROVIDED: 'OWNER',
  }[sourceType] || 'IMPORT');

/**
 * POST /api/v1/admin/businesses
 * Create a single salon listing
 */
export const createBusiness = async (req, res) => {
  try {
    const {
      name,
      phone,
      category,
      address,
      lat,
      lng,
      image_path,
      images,
      source_type,
      source_note,
      external_ref,
      alt_phone,
      publish_now,
      allow_no_phone,
      force_create,
    } = req.body;

    // Validate required fields
    if (!name || name.trim().length < 2) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_NAME',
        message: 'Name must be at least 2 characters',
      });
    }

    if (!phone && !allow_no_phone) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_PHONE',
        message: 'Phone number is required',
      });
    }

    if (!category) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_CATEGORY',
        message: 'Category is required',
      });
    }

    if (!address?.city) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_CITY',
        message: 'City is required',
      });
    }

    if (!source_type) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_SOURCE_TYPE',
        message: 'Source type is required',
      });
    }

    const result = await createListing(req.user._id, {
      name: name.trim(),
      phone,
      category,
      address: address || {},
      lat: lat ? Number(lat) : undefined,
      lng: lng ? Number(lng) : undefined,
      image_path,
      images: Array.isArray(images) ? images : undefined,
      source_type,
      source_note,
      external_ref,
      alt_phone,
      publish_now: publish_now === true,
      allow_no_phone: allow_no_phone === true,
      forceCreate: force_create === true,
    });

    // Return created salon with masked phone
    const { salon } = result;
    return res.status(201).json({
      success: true,
      message: 'Salon listing created successfully',
      data: {
        id: salon._id,
        salon_name: salon.salon_name,
        contact_number: salon.contact_number ? maskPhone(salon.contact_number) : null,
        claim_status: salon.claim_status,
        listing_status: salon.listing_status,
        source_type: salon.source_type,
        slug: salon.slug,
      },
    });
  } catch (error) {
    console.error('Error creating business:', error);
    if (error.message === 'SUPPRESSED_PHONE') {
      return res.status(400).json({
        success: false,
        code: 'SUPPRESSED_PHONE',
        message: 'This phone number is on the suppression list',
      });
    }
    if (error.message === 'DUPLICATE_FOUND') {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_FOUND',
        message: 'A matching listing already exists. Use force_create=true to override.',
      });
    }
    if (error.message === 'POSSIBLE_DUPLICATE') {
      return res.status(409).json({
        success: false,
        code: 'POSSIBLE_DUPLICATE',
        message: 'A similar listing exists. Review before creating.',
      });
    }
    if (error.message === 'INVALID_PHONE') {
      return res.status(400).json({
        success: false,
        code: 'INVALID_PHONE',
        message: 'Invalid phone number format',
      });
    }
    if (error.message === 'DUPLICATE_EXTERNAL_REF') {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_EXTERNAL_REF',
        message: 'A listing with this external reference already exists.',
      });
    }
    if (error?.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: Object.values(error.errors || {}).map((e) => e.message).join(', '),
      });
    }
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_KEY',
        message: 'A listing with the same external reference or slug already exists.',
      });
    }
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Failed to create listing',
      error: error.message,
    });
  }
};

/**
 * POST /api/v1/admin/businesses/check-duplicate
 * Live duplicate check while admin types
 */
export const checkDuplicate = async (req, res) => {
  try {
    const { name, phone, city, pincode, lat, lng } = req.body;

    if (!name && !phone) {
      return res.status(400).json({
        success: false,
        message: 'Provide name or phone to check',
      });
    }

    const { normalizePhone, normalizeName } = await import('../../services/listingCreateService.js');
    const normalizedName = normalizeName(name);
    const { phone: normPhone } = normalizePhone(phone);

    const { strong, weak } = await findDuplicates(
      normalizedName,
      normPhone,
      city,
      pincode,
      lat ? Number(lat) : undefined,
      lng ? Number(lng) : undefined
    );

    return res.json({
      success: true,
      data: {
        strong_matches: strong.map(s => ({
          id: s._id,
          salon_name: s.salon_name,
          contact_number: maskPhone(s.contact_number || s.whatsapp_number || s.phone),
          city: s.address?.city,
          claim_status: s.claim_status,
          listing_status: s.listing_status,
        })),
        weak_matches: weak.map(s => ({
          id: s._id,
          salon_name: s.salon_name,
          contact_number: maskPhone(s.contact_number || s.whatsapp_number || s.phone),
          city: s.address?.city,
          claim_status: s.claim_status,
          listing_status: s.listing_status,
        })),
      },
    });
  } catch (error) {
    console.error('Error checking duplicate:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to check duplicates',
    });
  }
};

/**
 * PATCH /api/v1/admin/businesses/:id
 * Edit a listing. Admins may edit unclaimed listings freely. Claimed listings
 * can still be corrected, but changing the verified phone requires an explicit
 * `force_update_phone: true` so the action is deliberate.
 */
export const updateBusiness = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findById(id);

    if (!salon || salon.is_deleted) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Listing not found' });
    }

    const body = req.body || {};
    const isClaimed = salon.is_claimed || salon.claim_status !== 'UNCLAIMED';

    // ---------- Phone changes (normalized + checked) ----------
    const nextPhoneRaw =
      body.contact_number !== undefined ? body.contact_number : body.phone;
    let nextPhone = null;
    let nextPhoneType = null;

    if (nextPhoneRaw !== undefined) {
      if (isClaimed && body.force_update_phone !== true) {
        return res.status(403).json({
          success: false,
          code: 'PHONE_LOCKED',
          message:
            'This listing is claimed. Send force_update_phone=true to change the verified phone.',
        });
      }

      const normalized = normalizePhone(nextPhoneRaw);
      if (normalized.error) {
        return res.status(400).json({
          success: false,
          code: normalized.error,
          message: 'Invalid phone number format',
        });
      }

      if (await isSuppressed(normalized.phone)) {
        return res.status(400).json({
          success: false,
          code: 'SUPPRESSED_PHONE',
          message: 'This phone number is on the suppression list',
        });
      }

      nextPhone = normalized.phone;
      nextPhoneType = normalized.phoneType;

      if (nextPhone !== salon.contact_number) {
        const { strong, weak } = await findDuplicates(
          normalizeName(body.salon_name || salon.salon_name),
          nextPhone,
          body.address?.city || salon.address?.city,
          body.address?.pincode || salon.address?.pincode,
          body.lat !== undefined ? Number(body.lat) : salon.lat,
          body.lng !== undefined ? Number(body.lng) : salon.lng
        );

        const otherMatches = [...strong, ...weak].filter(
          (m) => String(m._id) !== String(salon._id)
        );

        if (otherMatches.length > 0 && body.force_create !== true) {
          return res.status(409).json({
            success: false,
            code: 'DUPLICATE_PHONE',
            message: 'Another listing already uses this phone number.',
            data: {
              matches: otherMatches.slice(0, 5).map((m) => ({
                id: m._id,
                salon_name: m.salon_name,
                city: m.address?.city,
                claim_status: m.claim_status,
              })),
            },
          });
        }
      }
    }

    // ---------- Plain fields ----------
    if (body.salon_name !== undefined) {
      if (String(body.salon_name).trim().length < 2) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_NAME',
          message: 'Name must be at least 2 characters',
        });
      }
      salon.salon_name = String(body.salon_name).trim();
    }

    if (body.category !== undefined) salon.category = body.category;
    if (body.source_note !== undefined) salon.source_note = body.source_note;
    if (body.alt_phone !== undefined) salon.alt_phone = body.alt_phone;
    if (body.instagram_link !== undefined) salon.instagram_link = body.instagram_link;
    if (body.facebook_link !== undefined) salon.facebook_link = body.facebook_link;
    if (body.youtube_link !== undefined) salon.youtube_link = body.youtube_link;
    if (body.image_path !== undefined) salon.image_path = body.image_path;
    if (Array.isArray(body.images)) salon.images = body.images.filter(Boolean);

    if (body.lat !== undefined && body.lat !== null && body.lat !== '') {
      salon.lat = Number(body.lat);
    }
    if (body.lng !== undefined && body.lng !== null && body.lng !== '') {
      salon.lng = Number(body.lng);
    }

    if (body.address && typeof body.address === 'object') {
      const current = salon.address ? salon.address.toObject?.() || salon.address : {};
      salon.address = { ...current, ...body.address };
    }
    if (salon.address?.city) salon.city = salon.address.city;
    if (salon.address?.state) salon.state = salon.address.state;
    if (salon.address?.pincode) salon.pincode = salon.address.pincode;

    if (body.listing_status !== undefined) {
      const allowed = ['DRAFT', 'PUBLISHED', 'HIDDEN', 'CLOSED'];
      if (!allowed.includes(body.listing_status)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_LISTING_STATUS',
          message: `listing_status must be one of ${allowed.join(', ')}`,
        });
      }
      salon.listing_status = body.listing_status;
    }

    // ---------- Phone apply ----------
    if (nextPhone) {
      salon.contact_number = nextPhone;
      salon.whatsapp_number = nextPhone;
      salon.phone = nextPhone;
      salon.phone_type = nextPhoneType;
      salon.phone_source = phoneSourceFor(salon.source_type);
      salon.phone_updated_at = new Date();
    }

    // Recompute quality so admin edits are reflected
    salon.data_quality_score = scoreDataQuality({
      name: salon.salon_name,
      phone: salon.contact_number,
      phoneType: salon.phone_type,
      address: salon.address,
      lat: salon.lat,
      lng: salon.lng,
      image_path: salon.image_path,
    });
    if (salon.lat && salon.lng) salon.geocode_status = 'SUCCESS';

    await salon.save();

    return res.json({
      success: true,
      message: 'Listing updated successfully',
      data: serializeListing(salon, { revealPhone: true }),
    });
  } catch (error) {
    console.error('Error updating business:', error);
    if (error?.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: Object.values(error.errors || {}).map((e) => e.message).join(', '),
      });
    }
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Failed to update listing',
      ...(process.env.NODE_ENV !== 'production' ? { error: error.message } : {}),
    });
  }
};

/**
 * POST /api/v1/admin/businesses/:id/publish
 * Publish a draft listing
 */
export const publishBusiness = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findOneAndUpdate(
      { _id: id, is_deleted: { $ne: true } },
      { listing_status: 'PUBLISHED' },
      { new: true }
    );

    if (!salon) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    return res.json({
      success: true,
      message: 'Listing published',
      data: { id: salon._id, listing_status: salon.listing_status },
    });
  } catch (error) {
    console.error('Error publishing business:', error);
    return res.status(500).json({ success: false, message: 'Failed to publish' });
  }
};

/**
 * POST /api/v1/admin/businesses/:id/hide
 * Hide a published listing
 */
export const hideBusiness = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findOneAndUpdate(
      { _id: id, is_deleted: { $ne: true } },
      { listing_status: 'HIDDEN' },
      { new: true }
    );

    if (!salon) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    return res.json({
      success: true,
      message: 'Listing hidden',
      data: { id: salon._id, listing_status: salon.listing_status },
    });
  } catch (error) {
    console.error('Error hiding business:', error);
    return res.status(500).json({ success: false, message: 'Failed to hide' });
  }
};

/**
 * DELETE /api/v1/admin/businesses/:id
 * Soft-delete a listing. Claimed listings are protected unless
 * `?force=true` (or body.force=true) is supplied.
 */
export const deleteBusiness = async (req, res) => {
  try {
    const { id } = req.params;
    const force = req.query.force === 'true' || req.body?.force === true;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findById(id);

    if (!salon || salon.is_deleted) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    const isClaimed = salon.is_claimed || salon.claim_status !== 'UNCLAIMED';

    if (isClaimed && !force) {
      return res.status(409).json({
        success: false,
        code: 'CLAIMED_LISTING',
        message:
          'This listing is claimed. Deleting it will remove it from the owner. Send force=true to confirm.',
      });
    }

    if (salon.claim_status === 'PENDING' && !force) {
      return res.status(409).json({
        success: false,
        code: 'CLAIM_IN_PROGRESS',
        message: 'A claim is in progress for this listing.',
      });
    }

    salon.is_deleted = true;
    salon.listing_status = 'CLOSED';
    salon.deleted_at = new Date();
    salon.deleted_by = req.user?._id || null;
    salon.delete_reason = req.body?.reason || null;
    await salon.save();

    return res.json({
      success: true,
      message: 'Listing deleted',
      data: { id: salon._id },
    });
  } catch (error) {
    console.error('Error deleting business:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete' });
  }
};

/**
 * POST /api/v1/admin/businesses/:id/restore
 * Restore a soft-deleted listing.
 */
export const restoreBusiness = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findById(id);

    if (!salon) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    if (!salon.is_deleted) {
      return res.status(409).json({
        success: false,
        code: 'NOT_DELETED',
        message: 'Listing is not deleted',
      });
    }

    salon.is_deleted = false;
    salon.listing_status = 'DRAFT';
    salon.deleted_at = undefined;
    salon.deleted_by = undefined;
    salon.delete_reason = undefined;
    await salon.save();

    return res.json({
      success: true,
      message: 'Listing restored as draft',
      data: serializeListing(salon, { revealPhone: true }),
    });
  } catch (error) {
    console.error('Error restoring business:', error);
    return res.status(500).json({ success: false, message: 'Failed to restore listing' });
  }
};

/**
 * POST /api/v1/admin/businesses/:id/image
 * Upload a cover image and/or up to 5 gallery images.
 * multipart/form-data fields: `image` (single) and/or `gallery` (multiple).
 */
export const uploadBusinessImage = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findById(id);
    if (!salon || salon.is_deleted) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    const coverFile = req.files?.image?.[0] || (req.file?.fieldname === 'image' ? req.file : null);
    const galleryFiles = req.files?.gallery || [];

    if (!coverFile && galleryFiles.length === 0) {
      return res.status(400).json({
        success: false,
        code: 'NO_FILE',
        message: 'Attach an image in the `image` field or up to 5 in `gallery`.',
      });
    }

    const uploaded = [];

    if (coverFile) {
      const result = await uploadToCloudinary(coverFile.buffer, 'salon-listings');
      salon.image_path = result.secure_url;
      uploaded.push({ type: 'cover', url: result.secure_url, public_id: result.public_id });
    }

    if (galleryFiles.length > 0) {
      const existing = Array.isArray(salon.images) ? salon.images : [];
      for (const file of galleryFiles.slice(0, 5)) {
        const result = await uploadToCloudinary(file.buffer, 'salon-listings');
        existing.push(result.secure_url);
        uploaded.push({ type: 'gallery', url: result.secure_url, public_id: result.public_id });
      }
      salon.images = existing;
    }

    salon.data_quality_score = scoreDataQuality({
      name: salon.salon_name,
      phone: salon.contact_number,
      phoneType: salon.phone_type,
      address: salon.address,
      lat: salon.lat,
      lng: salon.lng,
      image_path: salon.image_path,
    });

    await salon.save();

    return res.status(201).json({
      success: true,
      message: 'Image(s) uploaded successfully',
      data: {
        id: salon._id,
        image_path: salon.image_path,
        images: salon.images,
        uploaded,
      },
    });
  } catch (error) {
    console.error('Error uploading listing image:', error);
    if (error?.message === 'Only image files are allowed') {
      return res.status(400).json({ success: false, code: 'INVALID_FILE', message: error.message });
    }
    return res.status(500).json({ success: false, message: 'Failed to upload image' });
  }
};

/**
 * DELETE /api/v1/admin/businesses/:id/image
 * Remove the cover image or one gallery image by URL.
 * Body/query: { url } for a gallery image, or { cover: true } to clear the cover.
 */
export const deleteBusinessImage = async (req, res) => {
  try {
    const { id } = req.params;
    const { url, cover } = req.body || {};
    const targetUrl = url || req.query.url;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findById(id);
    if (!salon || salon.is_deleted) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    if (cover === true || cover === 'true') {
      salon.image_path = undefined;
      if (Array.isArray(salon.images) && targetUrl) {
        salon.images = salon.images.filter((u) => u !== targetUrl);
      }
    } else if (targetUrl) {
      if (salon.image_path === targetUrl) {
        salon.image_path = undefined;
      }
      salon.images = (salon.images || []).filter((u) => u !== targetUrl);
    } else {
      return res.status(400).json({
        success: false,
        code: 'MISSING_TARGET',
        message: 'Provide the image `url` or set `cover: true`.',
      });
    }

    await salon.save();

    return res.json({
      success: true,
      message: 'Image removed',
      data: { id: salon._id, image_path: salon.image_path, images: salon.images },
    });
  } catch (error) {
    console.error('Error deleting listing image:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove image' });
  }
};

/**
 * GET /api/v1/admin/businesses
 * List businesses with filters (admin view). Phones are shown in full for
 * admins; pass `mask_phone=true` to mask them in the response.
 */
export const listBusinesses = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      claim_status,
      listing_status,
      source_type,
      city,
      include_deleted,
      mask_phone,
      sort = '-createdAt',
    } = req.query;

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));

    const query = {};
    if (include_deleted !== 'true') query.is_deleted = { $ne: true };

    if (search) {
      const rx = new RegExp(escapeRegex(String(search)), 'i');
      query.$or = [
        { salon_name: rx },
        { contact_number: rx },
        { whatsapp_number: rx },
        { 'address.city': rx },
      ];
    }

    if (claim_status) query.claim_status = claim_status;
    if (listing_status) query.listing_status = listing_status;
    if (source_type) query.source_type = source_type;
    if (city) query['address.city'] = { $regex: new RegExp(`^${escapeRegex(String(city))}$`, 'i') };

    const [salons, total] = await Promise.all([
      Salon.find(query)
        .sort(sort)
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      Salon.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: salons.map((s) =>
        serializeListing(s, { revealPhone: mask_phone !== 'true' })
      ),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        pages: Math.ceil(total / safeLimit) || 0,
      },
    });
  } catch (error) {
    console.error('Error listing businesses:', error);
    return res.status(500).json({ success: false, message: 'Failed to list' });
  }
};

/**
 * GET /api/v1/admin/businesses/stats
 * Listing dashboard counters.
 */
export const getBusinessStats = async (req, res) => {
  try {
    const base = { is_deleted: { $ne: true } };
    const [total, unclaimed, claimed, pending, draft, published, hidden, bySource] =
      await Promise.all([
        Salon.countDocuments(base),
        Salon.countDocuments({ ...base, claim_status: 'UNCLAIMED' }),
        Salon.countDocuments({ ...base, claim_status: 'VERIFIED' }),
        Salon.countDocuments({ ...base, claim_status: 'PENDING' }),
        Salon.countDocuments({ ...base, listing_status: 'DRAFT' }),
        Salon.countDocuments({ ...base, listing_status: 'PUBLISHED' }),
        Salon.countDocuments({ ...base, listing_status: 'HIDDEN' }),
        Salon.aggregate([
          { $match: base },
          { $group: { _id: '$source_type', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ]),
      ]);

    return res.json({
      success: true,
      data: {
        total,
        unclaimed,
        claimed,
        pending,
        draft,
        published,
        hidden,
        by_source: bySource.map((r) => ({ source_type: r._id || 'UNKNOWN', count: r.count })),
      },
    });
  } catch (error) {
    console.error('Error getting business stats:', error);
    return res.status(500).json({ success: false, message: 'Failed to get stats' });
  }
};

/**
 * GET /api/v1/admin/businesses/:id
 * Get single business details.
 */
export const getBusiness = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, code: 'INVALID_ID', message: 'Invalid listing id' });
    }

    const salon = await Salon.findById(id).lean();

    if (!salon || (salon.is_deleted && req.query.include_deleted !== 'true')) {
      return res.status(404).json({ success: false, message: 'Listing not found' });
    }

    return res.json({
      success: true,
      data: serializeListing(salon, { revealPhone: req.query.mask_phone !== 'true' }),
    });
  } catch (error) {
    console.error('Error getting business:', error);
    return res.status(500).json({ success: false, message: 'Failed to get' });
  }
};

/**
 * GET /api/v1/admin/suppression
 * List suppressed phone numbers.
 */
export const listSuppression = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const query = {};
    if (req.query.search) {
      query.phone = { $regex: escapeRegex(String(req.query.search)), $options: 'i' };
    }

    const [items, total] = await Promise.all([
      SuppressionList.find(query)
        .sort('-createdAt')
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      SuppressionList.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: items,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    });
  } catch (error) {
    console.error('Error listing suppression entries:', error);
    return res.status(500).json({ success: false, message: 'Failed to list suppression entries' });
  }
};

/**
 * POST /api/v1/admin/suppression
 * Suppress a phone number so it can never be imported or claimed.
 * Body: { phone, reason, business_id? }
 */
export const addSuppression = async (req, res) => {
  try {
    const { phone: rawPhone, reason, business_id } = req.body || {};

    if (!rawPhone) {
      return res.status(400).json({ success: false, code: 'MISSING_PHONE', message: 'phone is required' });
    }

    const allowedReasons = ['OWNER_OPT_OUT', 'LEGAL', 'DND', 'TAKEDOWN'];
    if (!allowedReasons.includes(reason)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_REASON',
        message: `reason must be one of ${allowedReasons.join(', ')}`,
      });
    }

    const normalized = normalizePhone(rawPhone);
    if (normalized.error) {
      return res.status(400).json({
        success: false,
        code: normalized.error,
        message: 'Invalid phone number format',
      });
    }

    const entry = await SuppressionList.findOneAndUpdate(
      { phone: normalized.phone },
      { phone: normalized.phone, reason, business_id: business_id || null },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Flag every listing using this phone so claim starts fail fast.
    await Salon.updateMany(
      {
        $or: [
          { contact_number: { $in: phoneVariants(normalized.phone) } },
          { whatsapp_number: { $in: phoneVariants(normalized.phone) } },
        ],
      },
      { $set: { is_suppressed: true } }
    );

    return res.status(201).json({ success: true, data: entry });
  } catch (error) {
    console.error('Error adding suppression entry:', error);
    return res.status(500).json({ success: false, message: 'Failed to add suppression entry' });
  }
};

/**
 * DELETE /api/v1/admin/suppression/:phone
 * Remove a number from the suppression list.
 */
export const removeSuppression = async (req, res) => {
  try {
    const normalized = normalizePhone(req.params.phone);
    if (normalized.error) {
      return res.status(400).json({
        success: false,
        code: normalized.error,
        message: 'Invalid phone number format',
      });
    }

    const removed = await SuppressionList.findOneAndDelete({ phone: normalized.phone });

    await Salon.updateMany(
      {
        $or: [
          { contact_number: { $in: phoneVariants(normalized.phone) } },
          { whatsapp_number: { $in: phoneVariants(normalized.phone) } },
        ],
      },
      { $set: { is_suppressed: false } }
    );

    if (!removed) {
      return res.status(404).json({ success: false, message: 'Suppression entry not found' });
    }

    return res.json({ success: true, message: 'Suppression entry removed' });
  } catch (error) {
    console.error('Error removing suppression entry:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove suppression entry' });
  }
};

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function serializeListing(salon, { revealPhone = false } = {}) {
  const obj = typeof salon.toObject === 'function' ? salon.toObject() : { ...salon };
  return {
    ...obj,
    contact_number: revealPhone ? obj.contact_number : maskPhone(obj.contact_number),
    whatsapp_number: revealPhone ? obj.whatsapp_number : maskPhone(obj.whatsapp_number),
  };
}

function maskPhone(phone) {
  if (!phone) return null;
  const s = String(phone);
  if (s.length <= 4) return s;
  return s.slice(0, -4).replace(/\d/g, '*') + s.slice(-4);
}

export default {
  createBusiness,
  checkDuplicate,
  updateBusiness,
  publishBusiness,
  hideBusiness,
  deleteBusiness,
  restoreBusiness,
  uploadBusinessImage,
  deleteBusinessImage,
  listBusinesses,
  getBusiness,
  getBusinessStats,
  listSuppression,
  addSuppression,
  removeSuppression,
};