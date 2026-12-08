import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const readRupees = (raw, fallback, min = 0, max = 100000) => {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

export const config = {
  port: parseInt(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  mongo: {
    uri: process.env.MONGO_URI || process.env.MONGODB_URI_TEST || (process.env.NODE_ENV === 'test' 
      ? 'mongodb://127.0.0.1:27017/salon_master_test' 
      : 'mongodb://localhost:27017/salon_master'),
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'fallback_secret',
   
  },
  razorpay: {
    // Accept both naming conventions used across the codebase/env files.
    keyId: process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_API_KEY,
    keySecret: process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_API_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  },
  wallet: {
    currency: 'INR',
    // Signup bonus is configurable (in rupees). Default ₹50, allowed 0–500.
    // Set SIGNUP_WALLET_BONUS_RUPEES=100 (or any value 0–500) to change it.
    signupBonusRupees: (() => {
      const raw = process.env.SIGNUP_WALLET_BONUS_RUPEES;
      if (raw === undefined || raw === '') return 50;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : 50;
    })(),
    signupBonusMinRupees: 0,
    signupBonusMaxRupees: 500,
  },
  paywall: {
    currency: 'INR',
    // Defaults are only used when neither the resource nor the DB catalogue
    // (PaywallProduct) provides a price.
    jobContactRupees: readRupees(process.env.PAYWALL_JOB_CONTACT_RUPEES, 20, 0, 5000),
    leadContactRupees: readRupees(process.env.PAYWALL_LEAD_CONTACT_RUPEES, 20, 0, 5000),
    employeeLeadContactRupees: readRupees(process.env.PAYWALL_EMPLOYEE_LEAD_CONTACT_RUPEES, 20, 0, 5000),
    featuredJobRupees: readRupees(process.env.PAYWALL_FEATURED_JOB_RUPEES, 199, 0, 50000),
    trainingVideoRupees: readRupees(process.env.PAYWALL_TRAINING_VIDEO_RUPEES, 299, 0, 50000),
    jobPostingRupees: readRupees(process.env.PAYWALL_JOB_POSTING_RUPEES, 99, 0, 50000),
    featuredJobDays: 30,
    // How many times a paid job may be edited (0 = never).
    jobPostingEditLimit: (() => {
      const raw = process.env.PAYWALL_JOB_POSTING_EDIT_LIMIT;
      if (raw === undefined || raw === '') return 1;
      const parsed = parseInt(raw, 10);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : 1;
    })(),
    // Free job posts granted to every salon each month. 0 means "always paid";
    // admins can override this per salon at runtime.
    jobPostingFreeLimit: (() => {
      const raw = process.env.PAYWALL_JOB_POSTING_FREE_LIMIT;
      if (raw === undefined || raw === '') return 0;
      const parsed = parseInt(raw, 10);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    })(),
  },
  email: {
    host: process.env.EMAIL_HOST,
    port: parseInt(process.env.EMAIL_PORT) || 587,
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
  whatsapp: {
    token: process.env.WHATSAPP_TOKEN,
    phoneId: process.env.WHATSAPP_PHONE_ID,
    groupId: process.env.WHATSAPP_GROUP_ID,
  },
  logging: {
    level: process.env.LOG_LEVEL || 'info',
  },
};