import express from 'express';
import multer from 'multer';
import {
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
} from '../../Controller/Admin/listingCreateController.js';
import { protect, authorizeDomain } from '../../Middlewares/authMiddleware/auth.js';

const router = express.Router();

// All admin routes require authentication and admin domain
router.use(protect);
router.use(authorizeDomain('admin', 'superadmin'));

// Image uploads are kept in memory and streamed straight to Cloudinary
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 6 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) {
      return cb(null, true);
    }
    return cb(new Error('Only image files are allowed'));
  },
});

// Single listing endpoints
router.post('/businesses', createBusiness);
router.post('/businesses/check-duplicate', checkDuplicate);
router.get('/businesses', listBusinesses);
router.get('/businesses/stats', getBusinessStats);
router.get('/businesses/:id', getBusiness);
router.patch('/businesses/:id', updateBusiness);
router.post('/businesses/:id/publish', publishBusiness);
router.post('/businesses/:id/hide', hideBusiness);
router.post('/businesses/:id/restore', restoreBusiness);
router.post(
  '/businesses/:id/image',
  imageUpload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'gallery', maxCount: 5 },
  ]),
  uploadBusinessImage
);
router.delete('/businesses/:id/image', deleteBusinessImage);
router.delete('/businesses/:id', deleteBusiness);

// Suppression list (phone numbers that must never be imported or claimed)
router.get('/suppression', listSuppression);
router.post('/suppression', addSuppression);
router.delete('/suppression/:phone', removeSuppression);

export default router;
