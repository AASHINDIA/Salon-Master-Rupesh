import Salon from '../Modal/Salon/Salon.js';
import SuppressionList from '../Modal/Suppression/SuppressionList.js';

/**
 * Simple string similarity (0-1) using Levenshtein distance
 */
function stringSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const len1 = a.length;
  const len2 = b.length;
  if (len1 === 0) return len2 === 0 ? 1 : 0;
  if (len2 === 0) return 0;

  const matrix = Array(len1 + 1).fill(null).map(() => Array(len2 + 1).fill(0));
  for (let i = 0; i <= len1; i++) matrix[i][0] = i;
  for (let j = 0; j <= len2; j++) matrix[0][j] = j;

  for (let i = 1; i <= len1; i++) {
    for (let j = 1; j <= len2; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }

  const maxLen = Math.max(len1, len2);
  return 1 - matrix[len1][len2] / maxLen;
}

/**
 * Normalize phone number to E.164 format
 * Handles Excel scientific notation, various formats
 */
export function normalizePhone(raw) {
  if (!raw) {
    return { phone: null, phoneType: 'MISSING', error: 'MISSING_PHONE' };
  }

  let s = String(raw).trim();

  // Handle Excel scientific notation (9.87E+09, 9.87654E+09)
  if (/^\d+(\.0+)?$/.test(s)) {
    s = s.split('.')[0];
  } else if (/^\d(\.\d+)?[eE]\+?\d+$/.test(s)) {
    s = String(Math.round(Number(s)));
  } else if (s.includes('.')) {
    // Remove decimal part if it's .0
    s = s.replace(/\.0+$/, '');
  }

  // Strip all non-digits
  const digits = s.replace(/\D/g, '');

  // Strip country code / leading zero for India
  let clean = digits;
  if (clean.startsWith('91') && clean.length === 12) {
    clean = clean.slice(2);
  } else if (clean.startsWith('0') && clean.length === 11) {
    clean = clean.slice(1);
  }

  // Validate Indian mobile: ^[6-9][0-9]{9}$
  if (/^[6-9]\d{9}$/.test(clean)) {
    return { phone: '+91' + clean, phoneType: 'MOBILE', error: null };
  }

  // Landline: 10-11 digits with STD code
  if (/^\d{10,11}$/.test(clean) && !/^[6-9]\d{9}$/.test(clean)) {
    return { phone: '+91' + clean, phoneType: 'LANDLINE', error: null };
  }

  return { phone: null, phoneType: 'INVALID', error: 'INVALID_PHONE' };
}

/**
 * Normalize name for duplicate matching
 */
export function normalizeName(raw) {
  if (!raw) return '';
  return String(raw)
    .toLowerCase()
    .trim()
    .replace(/[^\w\s]/g, '') // Remove punctuation
    .replace(/\s+/g, ' ')    // Collapse whitespace
    .replace(/\b(pvt|ltd|llp|inc|corp|the|and|&)\b/g, '') // Remove common business words
    .replace(/\s+/g, ' ')    // Re-collapse after removals
    .trim();
}

/**
 * Calculate fuzzy similarity between two names
 */
export function nameSimilarity(name1, name2) {
  const n1 = normalizeName(name1);
  const n2 = normalizeName(name2);
  if (!n1 || !n2) return 0;
  return stringSimilarity(n1, n2);
}

/**
 * Build likely stored variants of a phone number so legacy rows that used
 * 10-digit or 91-prefixed formats still match.
 */
export function phoneVariants(phone) {
  if (!phone) return [];
  const digits = String(phone).replace(/\D/g, '');
  const last10 = digits.slice(-10);
  const set = new Set([
    String(phone).trim(),
    digits,
    last10,
    `91${last10}`,
    `0${last10}`,
    `+91${last10}`,
  ]);
  return [...set].filter((v) => v && v !== '91' && v.length >= 10);
}

/**
 * Check if phone is on suppression list
 */
export async function isSuppressed(phone) {
  if (!phone) return false;
  const variants = phoneVariants(phone);
  const found = await SuppressionList.findOne({ phone: { $in: variants } }).lean();
  return !!found;
}

/**
 * Add phone to suppression list
 */
export async function addToSuppression(phone, reason, businessId = null) {
  return SuppressionList.findOneAndUpdate(
    { phone },
    { phone, reason, business_id: businessId },
    { upsert: true, new: true }
  );
}

/**
 * Score data quality (0-100)
 */
export function scoreDataQuality(data) {
  let score = 0;
  if (data.name && data.name.length >= 2) score += 20;
  if (data.phone && data.phoneType === 'MOBILE') score += 25;
  else if (data.phone && data.phoneType === 'LANDLINE') score += 15;
  if (data.address?.address_line) score += 15;
  if (data.address?.city) score += 10;
  if (data.address?.pincode) score += 10;
  if (data.lat && data.lng) score += 10;
  if (data.image_path) score += 10;
  return Math.min(100, score);
}

/**
 * Escape user input before using it inside a RegExp
 */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check for duplicates against existing salons
 */
export async function findDuplicates(normalizedName, phone, city, pincode, lat, lng) {
  const strong = [];
  const weak = [];

  if (!phone && !normalizedName) {
    return { strong, weak };
  }

  // Build query for potential matches
  const orConditions = [];

  if (phone) {
    const variants = phoneVariants(phone);
    orConditions.push({ contact_number: { $in: variants } });
    orConditions.push({ whatsapp_number: { $in: variants } });
    orConditions.push({ phone: { $in: variants } });
  }

  if (normalizedName && city) {
    orConditions.push({
      $and: [
        { 'address.city': { $regex: new RegExp(`^${escapeRegex(city)}$`, 'i') } },
        { salon_name: { $regex: new RegExp(escapeRegex(normalizedName), 'i') } },
      ],
    });
  }

  if (pincode) {
    orConditions.push({ 'address.pincode': pincode });
  }

  if (lat && lng) {
    orConditions.push({
      lat: { $gte: lat - 0.001, $lte: lat + 0.001 },
      lng: { $gte: lng - 0.001, $lte: lng + 0.001 },
    });
  }

  if (orConditions.length === 0) {
    return { strong, weak };
  }

  const matches = await Salon.find({
    $or: orConditions,
    is_deleted: { $ne: true },
  }).lean();

  for (const match of matches) {
    const matchPhone = match.contact_number || match.whatsapp_number || match.phone;
    const matchPhoneNorm = normalizePhone(matchPhone).phone || matchPhone;
    const samePhone = phone && matchPhoneNorm === phone;
    const matchName = normalizeName(match.salon_name);
    const sim = nameSimilarity(normalizedName, matchName);

    // Strong match: same phone + similar name + (same city when supplied)
    const sameCity =
      !city || (match.address?.city || '').toLowerCase() === city.toLowerCase();
    if (samePhone && sim >= 0.85 && sameCity) {
      strong.push(match);
    }
    // Weak match: same phone different name, or similar name + same pincode,
    // or nearly identical coordinates.
    else if (
      samePhone ||
      (sim >= 0.7 && pincode && match.address?.pincode === pincode) ||
      (lat && lng && match.lat && match.lng &&
        Math.abs(match.lat - lat) < 0.001 && Math.abs(match.lng - lng) < 0.001)
    ) {
      weak.push(match);
    }
  }

  return { strong, weak };
}

/**
 * Generate unique slug for salon
 */
export async function generateUniqueSlug(name, city) {
  const base = normalizeName(name).replace(/\s+/g, '-');
  const citySlug = city ? normalizeName(city).replace(/\s+/g, '-') : '';
  let slug = citySlug ? `${base}-${citySlug}` : base;
  slug = slug.substring(0, 80);

  let counter = 1;
  let finalSlug = slug;
  while (await Salon.exists({ $or: [{ slug: finalSlug }, { unique_name: finalSlug }] })) {
    counter++;
    finalSlug = `${slug}-${counter}`;
  }
  return finalSlug;
}

/**
 * Create a single salon listing
 */
export async function createListing(adminId, data, batchId = null) {
  // Normalize phone first so suppression / duplicate checks always compare
  // against the canonical stored format (+91XXXXXXXXXX).
  const { phone, phoneType, error: phoneError } = normalizePhone(data.phone);
  if (phoneError && !data.allowNoPhone) {
    throw new Error('INVALID_PHONE');
  }

  // Check suppression list (both normalized and raw input)
  if (phone && (await isSuppressed(phone))) {
    throw new Error('SUPPRESSED_PHONE');
  }
  if (data.phone && data.phone !== phone && (await isSuppressed(String(data.phone).trim()))) {
    throw new Error('SUPPRESSED_PHONE');
  }

  // Normalize name
  const normalizedName = normalizeName(data.name);

  // Same external reference from the same source = the same business.
  if (data.external_ref) {
    const existingRef = await Salon.findOne({
      source_type: data.source_type,
      external_ref: data.external_ref,
      is_deleted: { $ne: true },
    })
      .select('_id')
      .lean();
    if (existingRef && !data.forceCreate) {
      throw new Error('DUPLICATE_EXTERNAL_REF');
    }
  }

  // Check duplicates
  const { strong, weak } = await findDuplicates(
    normalizedName,
    phone,
    data.address?.city,
    data.address?.pincode,
    data.lat,
    data.lng
  );

  if (strong.length > 0 && !data.forceCreate) {
    throw new Error('DUPLICATE_FOUND');
  }

  if (weak.length > 0 && !data.forceCreate) {
    throw new Error('POSSIBLE_DUPLICATE');
  }

  // Map source type to phone_source
  const phoneSourceMap = {
    'ADMIN_ENTERED': 'OWNER',
    'IMPORTED_DIRECTORY': 'IMPORT',
    'PARTNER_FEED': 'IMPORT',
    'FIELD_AGENT': 'FIELD_AGENT',
    'CUSTOMER_SUBMITTED': 'CUSTOMER',
    'OWNER_PROVIDED': 'OWNER',
  };

  // Generate slug
  const slug = await generateUniqueSlug(data.name, data.address?.city);

  // Create salon
  const salon = new Salon({
    salon_name: data.name,
    slug,
    unique_name: slug,
    contact_number: phone,
    whatsapp_number: phone,
    phone: phone,
    phone_type: phoneType,
    phone_source: phoneSourceMap[data.source_type] || 'IMPORT',
    phone_updated_at: new Date(),
    category: data.category,
    address: data.address || {},
    city: data.address?.city,
    state: data.address?.state,
    pincode: data.address?.pincode,
    lat: data.lat,
    lng: data.lng,
    image_path: data.image_path,
    images: Array.isArray(data.images) ? data.images.filter(Boolean) : [],
    claim_status: 'UNCLAIMED',
    listing_status: data.publish_now ? 'PUBLISHED' : 'DRAFT',
    source_type: data.source_type,
    source_note: data.source_note,
    import_batch_id: batchId,
    external_ref: data.external_ref || undefined,
    alt_phone: data.alt_phone,
    data_quality_score: scoreDataQuality({
      name: data.name,
      phone,
      phoneType,
      address: data.address,
      lat: data.lat,
      lng: data.lng,
      image_path: data.image_path,
    }),
    geocode_status: data.lat && data.lng ? 'SUCCESS' : 'PENDING',
    user_id: adminId, // placeholder owner until a real owner claims it
    is_deleted: false,
  });

  await salon.save();

  return {
    salon,
    phone,
    phoneType,
    duplicates: { strong, weak },
  };
}

export default {
  normalizePhone,
  normalizeName,
  nameSimilarity,
  phoneVariants,
  isSuppressed,
  addToSuppression,
  scoreDataQuality,
  findDuplicates,
  generateUniqueSlug,
  createListing,
};