import fs from 'fs';
import path from 'path';
import { Parser } from 'json2csv';
import XLSX from 'xlsx';
import ImportBatch from '../Modal/Import/ImportBatch.js';
import ImportRow from '../Modal/Import/ImportRow.js';
import Salon from '../Modal/Salon/Salon.js';
import { normalizePhone, normalizeName, nameSimilarity, findDuplicates, isSuppressed, addToSuppression, generateUniqueSlug } from './listingCreateService.js';

/**
 * Parse uploaded file (CSV or XLSX) into rows
 */
export function parseFile(buffer, mimeType, fileName) {
  const isExcel = mimeType?.includes('spreadsheet') ||
    mimeType?.includes('excel') ||
    fileName?.endsWith('.xlsx') ||
    fileName?.endsWith('.xls');

  if (isExcel) {
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const json = XLSX.utils.sheet_to_json(sheet, { header: 1 });
    if (json.length < 2) {
      throw new Error('File is empty or has no data rows');
    }
    const headers = json[0];
    const rows = json.slice(1).map((row, idx) => {
      const obj = {};
      headers.forEach((h, i) => {
        obj[String(h || `col_${i}`)] = row[i];
      });
      obj._rowNumber = idx + 2; // Excel row number (1-indexed + header)
      return obj;
    });
    return { headers, rows };
  } else {
    // CSV
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) {
      throw new Error('File is empty or has no data rows');
    }
    const parseLine = (line) => {
      const result = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            current += '"';
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === ',' && !inQuotes) {
          result.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      result.push(current.trim());
      return result;
    };
    const headers = parseLine(lines[0]);
    const rows = lines.slice(1).map((line, idx) => {
      const values = parseLine(line);
      const obj = {};
      headers.forEach((h, i) => {
        obj[h] = values[i] || '';
      });
      obj._rowNumber = idx + 2;
      return obj;
    });
    return { headers, rows };
  }
}

/**
 * Validate a single row
 */
export function validateRow(row, batch) {
  const errors = [];
  const normalized = {};

  // Name validation
  const name = (row.name || row.salon_name || row.Name || '').toString().trim();
  if (!name || name.length < 2) {
    errors.push('INVALID_NAME');
  } else if (name.length > 120) {
    errors.push('NAME_TOO_LONG');
  } else if (/^[\p{Emoji}\s]+$/u.test(name)) {
    errors.push('INVALID_NAME');
  } else if (/https?:\/\/|www\./i.test(name)) {
    errors.push('SUSPICIOUS_NAME');
  }
  normalized.name = name;
  normalized.normalizedName = normalizeName(name);

  // Phone validation
  const phone = (row.phone || row.contact_number || row.Phone || row.Contact || '').toString().trim();
  const { phone: normPhone, phoneType, error: phoneError } = normalizePhone(phone);
  normalized.phone = normPhone;
  normalized.phoneType = phoneType;

  if (!normPhone && !batch.allow_no_phone) {
    errors.push('INVALID_PHONE');
  }
  if (!normPhone && phone) {
    errors.push('INVALID_PHONE');
  }

  // Fake phone detection
  if (normPhone) {
    const digits = normPhone.replace('+91', '');
    if (digits === '9999999999' || digits === '1234567890' ||
        /^(\d)\1{9}$/.test(digits)) {
      errors.push('FAKE_PHONE');
    }
  }

  // City validation
  const city = (row.city || row.City || '').toString().trim();
  if (!city) {
    errors.push('MISSING_CITY');
  }
  normalized.city = city;

  // State
  const state = (row.state || row.State || '').toString().trim();
  normalized.state = state;

  // Pincode
  const pincode = (row.pincode || row.pincode || row.Pin || '').toString().trim();
  if (pincode && !/^\d{6}$/.test(pincode)) {
    errors.push('INVALID_PINCODE');
  }
  normalized.pincode = pincode;

  // Address
  const address = (row.address || row.Address || '').toString().trim();
  normalized.address = address;

  // Category
  const category = (row.category || row.Category || batch.default_category || 'SALON').toString().trim();
  const validCategories = ['SALON', 'BARBER', 'PARLOUR', 'SPA', 'UNISEX', 'BRIDAL', 'BEAUTY', 'HAIR', 'NAIL', 'MAKEUP'];
  normalized.category = validCategories.includes(category.toUpperCase()) ? category.toUpperCase() : batch.default_category || 'SALON';

  // Lat/Lng
  const lat = parseFloat(row.lat || row.Lat || row.latitude);
  const lng = parseFloat(row.lng || row.Lng || row.longitude);
  normalized.lat = !isNaN(lat) ? lat : undefined;
  normalized.lng = !isNaN(lng) ? lng : undefined;

  // Alt phone
  const altPhone = (row.alt_phone || row.Alt_Phone || row.alternate_phone || '').toString().trim();
  if (altPhone) {
    const { phone: altNorm } = normalizePhone(altPhone);
    if (altNorm) normalized.altPhone = altNorm;
  }

  // Email
  const email = (row.email || row.Email || '').toString().trim();
  normalized.email = email;

  // External ref
  const extRef = (row.external_ref || row.External_Ref || row.external_id || '').toString().trim();
  normalized.externalRef = extRef;

  // Image
  const image = (row.image_path || row.Image || row.photo || '').toString().trim();
  normalized.imagePath = image || undefined;

  normalized.rowNumber = row._rowNumber;

  // Determine status
  if (errors.length > 0) {
    return { status: 'INVALID', errors, normalized };
  }

  return { status: 'VALID', errors: [], normalized };
}

/**
 * Deduplicate a row against database and other rows in the batch
 */
export async function dedupeRow(row, batch, seenPhones, seenNames) {
  const normalized = row.normalized;

  // Suppressed phone numbers must never be imported
  if (normalized.phone && (await isSuppressed(normalized.phone))) {
    return { status: 'INVALID', reason: 'SUPPRESSED_PHONE' };
  }

  // Idempotent re-import: the same external_ref from the same source is the
  // same business, so skip it instead of failing the unique index.
  if (normalized.externalRef) {
    const existing = await Salon.findOne({
      source_type: batch.source_type,
      external_ref: normalized.externalRef,
      is_deleted: { $ne: true },
    })
      .select('_id')
      .lean();
    if (existing) {
      return { status: 'DUPLICATE', reason: 'DUPLICATE_EXTERNAL_REF', matchedId: existing._id };
    }
  }

  // Check in-file duplicates
  if (normalized.phone && seenPhones.has(normalized.phone)) {
    return { status: 'DUPLICATE', reason: 'DUPLICATE_IN_FILE' };
  }
  if (normalized.normalizedName && seenNames.has(normalized.normalizedName)) {
    return { status: 'DUPLICATE', reason: 'DUPLICATE_IN_FILE' };
  }

  // Check against database
  const { strong, weak } = await findDuplicates(
    normalized.normalizedName,
    normalized.phone,
    normalized.city,
    normalized.pincode,
    normalized.lat,
    normalized.lng
  );

  if (strong.length > 0) {
    return { status: 'DUPLICATE', reason: 'DUPLICATE_IN_DB', matchedId: strong[0]._id };
  }

  if (weak.length > 0) {
    return { status: 'FLAGGED', reason: 'POSSIBLE_DUPLICATE', matchedId: weak[0]._id };
  }

  // Add to seen sets
  if (normalized.phone) seenPhones.add(normalized.phone);
  if (normalized.normalizedName) seenNames.add(normalized.normalizedName);

  return { status: 'VALID' };
}

/**
 * Process a batch preview: parse, validate, dedupe
 */
export async function processBatchPreview(batchId) {
  const batch = await ImportBatch.findById(batchId);
  if (!batch) throw new Error('BATCH_NOT_FOUND');
  if (batch.status !== 'UPLOADED' && batch.status !== 'PARSING') {
    throw new Error('BATCH_NOT_PROCESSABLE');
  }

  batch.status = 'PARSING';
  await batch.save();

  const fileBuffer = await getFileBuffer(batch.file_url);
  const { rows } = parseFile(fileBuffer, null, batch.file_name);

  batch.total_rows = rows.length;
  await batch.save();

  const seenPhones = new Set();
  const seenNames = new Set();
  let validCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;
  let flaggedCount = 0;

  for (const row of rows) {
    const { status, errors, normalized } = validateRow(row, batch);

    const importRow = new ImportRow({
      batch_id: batchId,
      row_number: row._rowNumber,
      raw_data: row,
      normalized,
      status,
      error_codes: errors,
    });

    if (status === 'VALID') {
      const dedupeResult = await dedupeRow(importRow, batch, seenPhones, seenNames);
      importRow.status = dedupeResult.status;
      if (dedupeResult.matchedId) {
        importRow.matched_business_id = dedupeResult.matchedId;
      }
      if (dedupeResult.reason) {
        importRow.error_codes = [...importRow.error_codes, dedupeResult.reason];
      }
    }

    await importRow.save();

    switch (importRow.status) {
      case 'VALID': validCount++; break;
      case 'DUPLICATE': duplicateCount++; break;
      case 'INVALID': invalidCount++; break;
      case 'FLAGGED': flaggedCount++; break;
    }
  }

  batch.valid_rows = validCount;
  batch.duplicate_rows = duplicateCount;
  batch.invalid_rows = invalidCount;
  batch.flagged_rows = flaggedCount;

  if (batch.total_rows > 1000) {
    batch.status = 'AWAITING_APPROVAL';
  } else {
    batch.status = 'VALIDATED';
  }

  await batch.save();

  return {
    batch,
    summary: {
      total: batch.total_rows,
      valid: validCount,
      duplicate: duplicateCount,
      invalid: invalidCount,
      flagged: flaggedCount,
      needsApproval: batch.status === 'AWAITING_APPROVAL',
    },
  };
}

/**
 * Execute the batch: create listings
 */
export async function executeBatch(batchId) {
  const batch = await ImportBatch.findById(batchId);
  if (!batch) throw new Error('BATCH_NOT_FOUND');
  
  // Handle already processed/processing batches gracefully
  if (batch.status === 'PROCESSING') {
    console.warn(`Batch ${batchId} is already PROCESSING, skipping duplicate execution`);
    return { batch, summary: { created: batch.created_rows, total: batch.total_rows, valid: batch.valid_rows } };
  }
  if (batch.status === 'COMPLETED') {
    console.warn(`Batch ${batchId} is already COMPLETED, skipping duplicate execution`);
    return { batch, summary: { created: batch.created_rows, total: batch.total_rows, valid: batch.valid_rows } };
  }
  if (batch.status === 'FAILED' || batch.status === 'CANCELLED' || batch.status === 'ROLLED_BACK') {
    throw new Error(`BATCH_NOT_READY: batch is in ${batch.status} state`);
  }
  if (batch.status !== 'VALIDATED' && batch.status !== 'AWAITING_APPROVAL') {
    throw new Error(`BATCH_NOT_READY: unexpected status ${batch.status}`);
  }

  batch.status = 'PROCESSING';
  await batch.save();

  try {
    const rows = await ImportRow.find({
      batch_id: batchId,
      status: { $in: ['VALID', 'FLAGGED'] },
    }).sort({ row_number: 1 });

    let createdCount = 0;
    const chunkSize = 500;
    let lastProcessed = batch.last_processed_row;

    for (let i = 0; i < rows.length; i += chunkSize) {
      // Check if batch was cancelled while processing
      const currentBatch = await ImportBatch.findById(batchId);
      if (currentBatch?.status === 'CANCELLED') {
        throw new Error('BATCH_CANCELLED');
      }

      const chunk = rows.slice(i, i + chunkSize);

      for (const row of chunk) {
        try {
          if (row.status === 'FLAGGED' && !batch.allow_no_phone) {
            row.status = 'SKIPPED';
            await row.save();
            continue;
          }

          const normalized = row.normalized;
          const slug = await generateUniqueSlug(normalized.name, normalized.city);

          const salon = new Salon({
            salon_name: normalized.name,
            slug,
            unique_name: slug,
            contact_number: normalized.phone,
            whatsapp_number: normalized.phone,
            phone: normalized.phone,
            phone_type: normalized.phoneType,
            phone_source: mapSourceToPhoneSource(batch.source_type),
            phone_updated_at: new Date(),
            category: normalized.category,
            address: {
              city: normalized.city,
              state: normalized.state,
              pincode: normalized.pincode,
              address_line: normalized.address,
            },
            lat: normalized.lat,
            lng: normalized.lng,
            image_path: normalized.imagePath,
            claim_status: 'UNCLAIMED',
            listing_status: batch.publish_mode === 'PUBLISH' ? 'PUBLISHED' : 'DRAFT',
            source_type: batch.source_type,
            source_note: batch.source_note,
            import_batch_id: batchId,
            external_ref: normalized.externalRef || undefined,
            alt_phone: normalized.altPhone,
            data_quality_score: calculateQuality(normalized),
            geocode_status: normalized.lat && normalized.lng ? 'SUCCESS' : 'PENDING',
            user_id: batch.created_by,
            is_deleted: false,
          });

          await salon.save();

          row.status = 'CREATED';
          row.created_business_id = salon._id;
          await row.save();

          createdCount++;
        } catch (err) {
          console.error(`Error creating row ${row.row_number}:`, err);
          row.status = 'INVALID';
          row.error_codes = [...(row.error_codes || []), 'CREATE_FAILED'];
          await row.save();
        }
      }

      lastProcessed = chunk[chunk.length - 1].row_number;
      batch.last_processed_row = lastProcessed;
      await batch.save();
    }

    batch.status = 'COMPLETED';
    batch.created_rows = createdCount;
    await batch.save();

    return {
      batch,
      summary: {
        created: createdCount,
        total: batch.total_rows,
        valid: batch.valid_rows,
      },
    };
  } catch (error) {
    // Fatal error - mark batch as FAILED
    console.error(`Batch ${batchId} execution failed:`, error);
    batch.status = 'FAILED';
    await batch.save();
    throw error;
  }
}

/**
 * Rollback a batch: remove unclaimed listings
 */
export async function rollbackBatch(batchId) {
  const batch = await ImportBatch.findById(batchId);
  if (!batch) throw new Error('BATCH_NOT_FOUND');

  const rows = await ImportRow.find({
    batch_id: batchId,
    status: 'CREATED',
  });

  let removed = 0;
  let kept = 0;

  for (const row of rows) {
    if (!row.created_business_id) continue;

    const salon = await Salon.findById(row.created_business_id);
    if (!salon) continue;

    if (!salon.is_deleted && salon.claim_status === 'UNCLAIMED') {
      salon.is_deleted = true;
      salon.listing_status = 'CLOSED';
      await salon.save();
      removed++;
    } else {
      kept++;
    }
  }

  batch.status = 'ROLLED_BACK';
  await batch.save();

  return {
    batch,
    summary: { removed, kept, total: rows.length },
  };
}

/**
 * Cancel a batch (including stuck PROCESSING batches)
 * Cleans up any partially created listings
 */
export async function cancelBatch(batchId) {
  const batch = await ImportBatch.findByIdAndUpdate(
    batchId,
    { status: 'CANCELLED' },
    { new: true }
  );

  if (!batch) throw new Error('BATCH_NOT_FOUND');

  // Clean up any salons that were already created during processing
  const createdRows = await ImportRow.find({
    batch_id: batchId,
    status: 'CREATED',
    created_business_id: { $exists: true, $ne: null },
  }).select('created_business_id');

  for (const row of createdRows) {
    if (row.created_business_id) {
      await Salon.findByIdAndDelete(row.created_business_id);
    }
  }

  // Delete all import rows
  await ImportRow.deleteMany({ batch_id: batchId });

  return batch;
}

/**
 * Approve a batch (second admin)
 */
export async function approveBatch(batchId, approverId) {
  const batch = await ImportBatch.findByIdAndUpdate(
    batchId,
    {
      approved_by: approverId,
      status: 'VALIDATED',
    },
    { new: true }
  );

  if (!batch) throw new Error('BATCH_NOT_FOUND');

  return batch;
}

/**
 * Helper functions
 */
function mapSourceToPhoneSource(sourceType) {
  const map = {
    'ADMIN_ENTERED': 'OWNER',
    'IMPORTED_DIRECTORY': 'IMPORT',
    'PARTNER_FEED': 'IMPORT',
    'FIELD_AGENT': 'FIELD_AGENT',
    'CUSTOMER_SUBMITTED': 'CUSTOMER',
    'OWNER_PROVIDED': 'OWNER',
  };
  return map[sourceType] || 'IMPORT';
}

function calculateQuality(normalized) {
  let score = 0;
  if (normalized.name && normalized.name.length >= 2) score += 20;
  if (normalized.phone && normalized.phoneType === 'MOBILE') score += 25;
  else if (normalized.phone && normalized.phoneType === 'LANDLINE') score += 15;
  if (normalized.address) score += 15;
  if (normalized.city) score += 10;
  if (normalized.pincode) score += 10;
  if (normalized.lat && normalized.lng) score += 10;
  if (normalized.imagePath) score += 10;
  return Math.min(100, score);
}

async function getFileBuffer(fileUrl) {
  // In production, fetch from S3/Cloudinary
  // For now, assume local file or base64
  if (fileUrl.startsWith('data:')) {
    const base64 = fileUrl.split(',')[1];
    return Buffer.from(base64, 'base64');
  }
  if (fileUrl.startsWith('/')) {
    return fs.readFileSync(fileUrl);
  }
  // Fetch from URL
  const response = await fetch(fileUrl);
  return Buffer.from(await response.arrayBuffer());
}

export default {
  parseFile,
  validateRow,
  dedupeRow,
  processBatchPreview,
  executeBatch,
  rollbackBatch,
  cancelBatch,
  approveBatch,
};