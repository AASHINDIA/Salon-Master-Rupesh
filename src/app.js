// ---------------------------
// Core Framework & Middleware Imports
// ---------------------------
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import hpp from 'hpp';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { xss } from 'express-xss-sanitizer';

// Scheduled jobs (skipped in tests to avoid keeping the process alive)
if (process.env.NODE_ENV !== 'test') {
  await import('./Controller/Cronjob/cronJobs.js');
}

// Shared middleware
import notFound from './Middlewares/notFound.js';
import { errorHandler } from './Middlewares/errorHandler.js';
import { walletRateLimiter } from './Middlewares/rateLimit.js';
import { metricsMiddleware } from './monitoring/metrics.js';
import { clientIpKey } from './Utils/clientIp.js';

// Wallet / payments module (existing)
import walletRoutes from './modules/wallet/routes.js';
import paymentRoutes from './modules/payment/routes.js';
import transactionRoutes from './modules/transaction/routes.js';
import notificationRoutes from './modules/notification/routes.js';
import walletAdminRoutes from './modules/admin/routes.js';
import docsRoutes from './docs/routes.js';
import monitoringRoutes from './monitoring/routes.js';
import paywallRoutes from './modules/paywall/routes.js';
import paywallAdminRoutes from './modules/paywall/admin/routes.js';
import jobPostQuotaAdminRoutes from './modules/jobpost/admin/routes.js';

// ---------------------------
// Route definitions
// ---------------------------
// Training system (courses, lessons, providers). Replaces the old /TraningVideos + /tranging routes.
import trainingRoutes from './Route/Training/training.routes.js';
import authRout from './Route/authRoute/authRoute.js';
import CategoryRuoute from './Route/Compony/Category.js';
import ProductRuoute from './Route/Compony/ProductRoute.js';

// Old training video API (kept on disk for the paywall/admin dashboard, no longer mounted).
// import TraningVideos from './Route/SuperAdmin/TraningVideosRoute/TraningVideosRoute.js';
import candidate from './Route/Worker/candidateRoutes.js';
import salon from './Route/Salon/salonRoutes.js';
import claimReview from './Route/Salon/claimReviewRoutes.js';
import compnay from './Route/Compony/companyRoutes.js';
import JobPost from './Route/JOB/jobPostingRoutes.js';
import JobApp from './Route/JOB/jobApplicationRoutes.js';
import OrderRecived from './Route/OrderRecived/OrderRecived.js';
import addSalary from './Route/SalaryManagement/Salarymangement.js';
import UserManagement from './Route/UserManagement/UserMangement.js';
import DashboardApi from './Route/DashboardApi/DashboardApi.js';
import SkillRoute from './Route/SkillRoute/SkillRoute.js';
// import RouteData from './Route/State/State.js';
import ItemsRoute from './Route/storeRoute/storeRoute.js';
import PremissionRoute from './Route/authRoute/permissionRoutes.js';
import listingCreate from './Route/Admin/listingCreateRoutes.js';
import bulkImport from './Route/Admin/bulkImportRoutes.js';
import cartRoute from './Route/Cart/CartRoute.js';
import ShowDataRoute from './Route/ShowData/ShowDataRoute.js';
import salseFigureRoute from './Route/SalseFigure/SalseFigure.js';
import importuserfromexcle from './Route/ImportdataRoute/ImportData.js';
import sopproduct from './Route/sopandProduct/sopandProduct.js';
import jobandworker from './Route/FindJobandWorker/FindJobWorker.js';
import updateApplicationStatus from './Route/ApplicationStausUpdate/ApplicationStausUpdate.js';
import Franchisee from './Route/FTM/Franchisee.js';
import dummaydata from './Route/dummayData/dummaydataRoute.js';
import UploadFile from './Route/FTM/UploadFile/UploadFile.js';
import trakingroute from './Route/UserTraking/UserTrakingRoute.js';
import locationdata from './Route/State_county_city/location.js';
import SallerRoute from './Route/SaleRoute/commonsaller.js';
import { razorpayWebhook } from './Controller/saleandbuysalon/listingPayment.js';
import listing from './Route/ListingRoute/ListingRoute.js';
import ListingManage from './Route/ListingRoute/ListingManagement.js';
import Planroute from './Route/Trangin/plan.js';
import listingPlanRoute from './Route/Trangin/listingPlan.js';
import paymentroute from './Route/Trangin/Payment.js';
import interested from './Route/InterestedRoute/InterestedRoute.js';
import premiumRoutes from './Route/Premium/premiumRoute.js';
import { premiumWebhook } from './Controller/Premium/premiumPayment.js';
import { trainingRazorpayWebhook } from './Controller/Training/purchase.js';
import leadsdatasalonemp from './Route/salon_leads/leads.routes.js';

const app = express();

// Trust the first proxy (nginx / PM2) so req.ip and secure cookies work
app.set('trust proxy', 1);
app.disable('x-powered-by');

// ---------------------------
// 🛡️ Security Middlewares
// ---------------------------
app.use(helmet()); // Security headers first
app.use(compression()); // Compress responses early
app.use(xss()); // XSS protection

// CORS: when CORS_ORIGINS is configured (comma-separated allowlist), only
// those origins are reflected. Without it, keep the previous permissive
// behaviour so existing clients are not broken.
const corsAllowlist = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin: corsAllowlist.length
    ? (origin, callback) => {
        // Allow non-browser clients (no Origin header) and listed origins.
        if (!origin || corsAllowlist.includes(origin)) return callback(null, true);
        return callback(null, false);
      }
    : true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
}));

// ⚠️ Webhooks must receive the RAW body for signature verification,
// so they are registered BEFORE express.json() / express.urlencoded().
app.post('/api/v1/premium/webhook', express.raw({ type: 'application/json' }), premiumWebhook);
app.post('/api/v1/sallerroute/listing/payment/webhook', express.raw({ type: 'application/json' }), razorpayWebhook);
app.post('/api/v1/training/purchase/webhook/razorpay', express.raw({ type: 'application/json' }), trainingRazorpayWebhook);

// Body parsers (after webhooks)
// Capture the raw body so Razorpay webhook signatures can be verified.
// `express.json()` is still applied after the dedicated raw webhook routes.
app.use(express.json({
  // Keep bodies small to stop memory-exhaustion floods. Large payloads are
  // multipart uploads (multer) which are not parsed here.
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '1mb', parameterLimit: 1000 }));

app.use(cookieParser()); // Parse cookies
app.use(hpp()); // HTTP Parameter Pollution protection

// Request logging
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}
app.use(metricsMiddleware);

// ---------------------------
// 🚫 Rate Limiting (tiered)
// ---------------------------
// `clientIpKey` normalizes IPv6 addresses to their /64 subnet so a single
// IPv6 client cannot bypass limits by rotating addresses.
// Reads are generous so normal browsing is never affected; writes are capped
// lower. The OTP-specific limits (4 sends / 5 min per phone, auto-expiring
// blocks) live in services/otpRateLimit.js and the route middlewares.
const readLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKey,
  message: {
    success: false,
    error: { code: 429, message: 'Too many requests from this IP, please try again later' },
  },
});

const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKey,
  message: {
    success: false,
    error: { code: 429, message: 'Too many write requests from this IP, please try again later' },
  },
});

app.use('/api', (req, res, next) =>
  ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
    ? readLimiter(req, res, next)
    : writeLimiter(req, res, next)
);

// ---------------------------
// 🏠 Base & Health
// ---------------------------
app.get('/', (req, res) => {
  res.send('Salon Master is Running Smoothly!');
});

app.get('/healthz', (req, res) => {
  res.json({ success: true, status: 'ok' });
});

// Monitoring (public for Prometheus scraping)
app.use('/api/monitoring', monitoringRoutes);

// API Documentation (public)
app.use('/api/docs', docsRoutes);

// ---------------------------
// 💼 Wallet / Payments module (existing)
// ---------------------------
app.use('/api/v1/wallet', walletRateLimiter, walletRoutes);
app.use('/api/v1/payment', paymentRoutes);
app.use('/api/v1/transactions', transactionRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/admin', walletAdminRoutes);
app.use('/api/v1/admin/paywall', paywallAdminRoutes);
app.use('/api/v1/admin/jobpost-quotas', jobPostQuotaAdminRoutes);
app.use('/api/v1/paywall', paywallRoutes);

// ---------------------------
// 🏠 Application Routes
// ---------------------------
app.use('/api/v1/auth', authRout);
app.use('/api/v1/training', trainingRoutes);
app.use('/api/v1/paymentroute', paymentroute);
app.use('/api/v1/leadsdata', leadsdatasalonemp);
app.use('/api/v1/permission', PremissionRoute);
app.use('/api/v1/plan', Planroute);
app.use('/api/v1/listing-plan', listingPlanRoute);

// Product routes
app.use('/api/v1/category', CategoryRuoute);
app.use('/api/v1/product', ProductRuoute);

// Replaced by /api/v1/training (see Route/Training/training.routes.js).
// app.use('/api/v1/TraningVideos', TraningVideos);
app.use('/api/v1/candidate', candidate);
app.use('/api/v1/salon', salon);
app.use('/api/v1/admin', claimReview);
app.use('/api/v1/compnay', compnay);

app.use('/api/v1/trakingroute', trakingroute);
app.use('/api/v1/locationdata', locationdata);

// Jobs
app.use('/api/v1/jobpost', JobPost);
app.use('/api/v1/jobapp', JobApp);
app.use('/api/v1/addSalary', addSalary);
app.use('/api/v1/skill', SkillRoute);

// Orders & cart
app.use('/api/v1/OrderRecived', OrderRecived);
app.use('/api/v1/cart', cartRoute);

// Users & dashboard
app.use('/api/v1/userManagement', UserManagement);
app.use('/api/v1/DashboardApi', DashboardApi);
// app.use('/api/v1/dataget', RouteData);

// Store
app.use('/api/v1/itemsroute', ItemsRoute);
app.use('/api/v1/admin', listingCreate);
app.use('/api/v1/admin', bulkImport);
app.use('/api/v1/show', ShowDataRoute);
app.use('/api/v1/salefigure', salseFigureRoute);
app.use('/api/v1/importuserfromexcle', importuserfromexcle);
app.use('/api/v1/sopproduct', sopproduct);

// Jobs & workers
app.use('/api/v1/jobandworker', jobandworker);
app.use('/api/v1/update', updateApplicationStatus);
app.use('/api/v1', Franchisee);
app.use('/api/v1', UploadFile);
app.use('/api/v1', dummaydata);

// Listings / sales
app.use('/api/v1/sallerroute', SallerRoute);
app.use('/api/v1/listing', listing);
app.use('/api/v1/listing_managment', ListingManage);

// Premium subscriptions
app.use('/api/v1/premium', premiumRoutes);

// Interested
app.use('/api/v1/interested', interested);

// ---------------------------
// 🧱 Error Handlers
// ---------------------------
app.use(notFound);
app.use(errorHandler);

export default app;
