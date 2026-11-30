import express from 'express';
import {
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
} from '../../Controller/Admin/bulkImportController.js';
import { protect, authorizeDomain } from '../../Middlewares/authMiddleware/auth.js';

const router = express.Router();

// All admin routes require authentication and admin domain
router.use(protect);
router.use(authorizeDomain('admin', 'superadmin'));

// Bulk import endpoints
router.get('/import/template', downloadTemplate);
router.post('/import/batches', upload.single('file'), uploadBatch);
router.get('/import/batches', listBatches);
router.get('/import/batches/:id', getBatch);
router.get('/import/batches/:id/rows', getBatchRows);
router.post('/import/batches/:id/confirm', confirmBatch);
router.post('/import/batches/:id/approve', approveBatchEndpoint);
router.post('/import/batches/:id/cancel', cancelBatchEndpoint);
router.post('/import/batches/:id/rollback', rollbackBatchEndpoint);
router.get('/import/batches/:id/errors.csv', downloadErrors);

export default router;