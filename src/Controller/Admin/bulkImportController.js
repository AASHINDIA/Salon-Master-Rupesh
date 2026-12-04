import multer from 'multer';
import { Parser } from 'json2csv';
import ImportBatch from '../../Modal/Import/ImportBatch.js';
import ImportRow from '../../Modal/Import/ImportRow.js';
import Salon from '../../Modal/Salon/Salon.js';
import {
  parseFile,
  processBatchPreview,
  executeBatch,
  rollbackBatch,
  cancelBatch,
  approveBatch,
} from '../../services/bulkImportService.js';
import crypto from 'crypto';

// Configure multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = [
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only CSV and XLSX files are allowed'), false);
    }
  },
});

/**
 * POST /api/v1/admin/import/batches
 * Upload file and create import batch (preview)
 */
export const uploadBatch = async (req, res) => {
  try {
    const {
      source_type,
      source_note,
      default_category,
      mode,
      publish_mode,
      allow_no_phone,
    } = req.body;

    if (!req.file) {
      return res.status(400).json({
        success: false,
        code: 'NO_FILE',
        message: 'CSV/XLSX file is required',
      });
    }

    if (!source_type) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_SOURCE_TYPE',
        message: 'source_type is required',
      });
    }

    // Compute file hash for idempotency
    const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');

    // Check if same file already imported
    const existing = await ImportBatch.findOne({ file_hash: fileHash });
    if (existing && !['CANCELLED', 'FAILED', 'ROLLED_BACK'].includes(existing.status)) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_FILE',
        message: 'This file has already been imported',
        data: { batchId: existing._id },
      });
    }

    // Create batch record (with idempotency - handle race condition)
    let batch;
    try {
      batch = new ImportBatch({
        created_by: req.user._id,
        file_name: req.file.originalname,
        file_url: `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`, // temporary inline storage
        file_hash: fileHash,
        source_type,
        source_note,
        default_category,
        mode: mode || 'SKIP_EXISTING',
        publish_mode: publish_mode || 'DRAFT',
        allow_no_phone: allow_no_phone === 'true',
      });

      await batch.save();
    } catch (saveError) {
      // Handle race condition: another request created the same batch
      if (saveError.code === 11000 && saveError.keyPattern?.file_hash) {
        const existing = await ImportBatch.findOne({ file_hash: fileHash });
        if (existing) {
          // If existing batch is in a terminal state, reset it for reprocessing
          if (['CANCELLED', 'FAILED', 'ROLLED_BACK'].includes(existing.status)) {
            existing.status = 'UPLOADED';
            existing.source_type = source_type;
            existing.source_note = source_note;
            existing.default_category = default_category;
            existing.mode = mode || 'SKIP_EXISTING';
            existing.publish_mode = publish_mode || 'DRAFT';
            existing.allow_no_phone = allow_no_phone === 'true';
            existing.file_name = req.file.originalname;
            existing.file_url = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
            existing.total_rows = 0;
            existing.valid_rows = 0;
            existing.duplicate_rows = 0;
            existing.invalid_rows = 0;
            existing.flagged_rows = 0;
            existing.created_rows = 0;
            existing.last_processed_row = 0;
            existing.error_file_url = undefined;
            await existing.save();
            await ImportRow.deleteMany({ batch_id: existing._id });
          }
          batch = existing;
        }
      } else {
        throw saveError;
      }
    }

    // Process preview (parse, validate, dedupe)
    const result = await processBatchPreview(batch._id);

    return res.status(201).json({
      success: true,
      message: 'Batch uploaded and preview generated',
      data: {
        batch: result.batch,
        summary: result.summary,
      },
    });
  } catch (error) {
    console.error('Error uploading batch:', error);
    if (error.message === 'BATCH_NOT_PROCESSABLE') {
      return res.status(400).json({ success: false, message: 'Batch cannot be processed' });
    }
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Failed to upload batch',
      error: error.message,
    });
  }
};

/**
 * GET /api/v1/admin/import/batches/:id
 * Get batch status and summary
 */
export const getBatch = async (req, res) => {
  try {
    const { id } = req.params;
    const batch = await ImportBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }
    return res.json({
      success: true,
      data: batch,
    });
  } catch (error) {
    console.error('Error getting batch:', error);
    return res.status(500).json({ success: false, message: 'Failed to get batch' });
  }
};

/**
 * GET /api/v1/admin/import/batches/:id/rows
 * Browse rows with filtering by status
 */
export const getBatchRows = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, page = 1, limit = 50 } = req.query;

    const query = { batch_id: id };
    if (status) query.status = status;

    const [rows, total] = await Promise.all([
      ImportRow.find(query)
        .sort({ row_number: 1 })
        .skip((page - 1) * limit)
        .limit(Number(limit))
        .lean(),
      ImportRow.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error getting batch rows:', error);
    return res.status(500).json({ success: false, message: 'Failed to get rows' });
  }
};

/**
 * POST /api/v1/admin/import/batches/:id/confirm
 * Start processing after preview (for batches <= 1000 rows)
 */
export const confirmBatch = async (req, res) => {
  try {
    const { id } = req.params;
    const batch = await ImportBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }
    if (batch.status !== 'VALIDATED') {
      return res.status(400).json({
        success: false,
        message: 'Batch is not ready for processing',
      });
    }

    // Start processing in background (executeBatch will update status to PROCESSING)
    executeBatch(id).catch(err => console.error(`Batch ${id} execution failed:`, err));

    // Return current batch state (still VALIDATED, will change to PROCESSING when executeBatch runs)
    return res.json({
      success: true,
      message: 'Batch processing started',
      data: batch,
    });
  } catch (error) {
    console.error('Error confirming batch:', error);
    return res.status(500).json({ success: false, message: 'Failed to start processing' });
  }
};

/**
 * POST /api/v1/admin/import/batches/:id/approve
 * Second-admin approval for batches > 1000 rows
 */
export const approveBatchEndpoint = async (req, res) => {
  try {
    const { id } = req.params;
    const batch = await ImportBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }
    if (batch.status !== 'AWAITING_APPROVAL') {
      return res.status(400).json({
        success: false,
        message: 'Batch is not awaiting approval',
      });
    }

    await approveBatch(id, req.user._id);

    // Start processing
    const updatedBatch = await approveBatch(id, req.user._id);
    
    // Start processing
    executeBatch(id).catch(err => console.error(`Batch ${id} execution failed:`, err));

    return res.json({
      success: true,
      message: 'Batch approved and processing started',
      data: updatedBatch,
    });
  } catch (error) {
    console.error('Error approving batch:', error);
    return res.status(500).json({ success: false, message: 'Failed to approve batch' });
  }
};

/**
 * POST /api/v1/admin/import/batches/:id/cancel
 * Cancel batch (including stuck PROCESSING batches)
 */
export const cancelBatchEndpoint = async (req, res) => {
  try {
    const { id } = req.params;
    const batch = await ImportBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }
    // Allow cancelling PROCESSING batches (they may be stuck)
    if (['COMPLETED', 'ROLLED_BACK'].includes(batch.status)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot cancel batch in current state',
      });
    }

    const cancelledBatch = await cancelBatch(id);

    return res.json({
      success: true,
      message: 'Batch cancelled',
      data: cancelledBatch,
    });
  } catch (error) {
    console.error('Error cancelling batch:', error);
    return res.status(500).json({ success: false, message: 'Failed to cancel batch' });
  }
};

/**
 * POST /api/v1/admin/import/batches/:id/rollback
 * Rollback batch: remove unclaimed listings
 */
export const rollbackBatchEndpoint = async (req, res) => {
  try {
    const { id } = req.params;
    const batch = await ImportBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }
    if (batch.status !== 'COMPLETED') {
      return res.status(400).json({
        success: false,
        message: 'Only completed batches can be rolled back',
      });
    }

    const result = await rollbackBatch(id);

    return res.json({
      success: true,
      message: 'Rollback completed',
      data: {
        batch: result.batch,
        summary: result.summary,
      },
    });
  } catch (error) {
    console.error('Error rolling back batch:', error);
    return res.status(500).json({ success: false, message: 'Failed to rollback batch' });
  }
};

/**
 * GET /api/v1/admin/import/batches/:id/errors.csv
 * Download error report as CSV
 */
export const downloadErrors = async (req, res) => {
  try {
    const { id } = req.params;
    const batch = await ImportBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    const rows = await ImportRow.find({
      batch_id: id,
      status: { $in: ['INVALID', 'DUPLICATE', 'FLAGGED', 'SKIPPED'] },
    }).sort({ row_number: 1 }).lean();

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No errors found' });
    }

    const fields = [
      'row_number',
      'status',
      'error_codes',
      'name',
      'phone',
      'city',
      'category',
      'matched_business_id',
    ];

    const csvRows = rows.map(r => ({
      row_number: r.row_number,
      status: r.status,
      error_codes: (r.error_codes || []).join(';'),
      name: r.normalized?.name || '',
      phone: r.normalized?.phone || '',
      city: r.normalized?.city || '',
      category: r.normalized?.category || '',
      matched_business_id: r.matched_business_id || '',
    }));

    const parser = new Parser({ fields });
    const csv = parser.parse(csvRows);

    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', `attachment; filename="import-errors-${id}.csv"`);
    return res.send(csv);
  } catch (error) {
    console.error('Error downloading errors:', error);
    return res.status(500).json({ success: false, message: 'Failed to download errors' });
  }
};

/**
 * GET /api/v1/admin/import/template
 * Download CSV template
 */
export const downloadTemplate = async (req, res) => {
  try {
    const fields = [
      'name',
      'phone',
      'category',
      'city',
      'state',
      'pincode',
      'address',
      'lat',
      'lng',
      'alt_phone',
      'email',
      'external_ref',
      'image_path',
    ];

    const parser = new Parser({ fields });
    const csv = parser.parse([{}], { header: true });

    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="salon_import_template.csv"');
    return res.send(csv);
  } catch (error) {
    console.error('Error downloading template:', error);
    return res.status(500).json({ success: false, message: 'Failed to download template' });
  }
};

/**
 * GET /api/v1/admin/import/batches
 * List all import batches
 */
export const listBatches = async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    const query = {};
    if (status) query.status = status;

    const [batches, total] = await Promise.all([
      ImportBatch.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(Number(limit))
        .lean(),
      ImportBatch.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: batches,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error listing batches:', error);
    return res.status(500).json({ success: false, message: 'Failed to list batches' });
  }
};

export { upload };

export default {
  uploadBatch,
  getBatch,
  getBatchRows,
  confirmBatch,
  approveBatchEndpoint,
  cancelBatchEndpoint,
  rollbackBatchEndpoint,
  downloadErrors,
  downloadTemplate,
  listBatches,
  upload,
};