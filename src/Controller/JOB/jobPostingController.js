
import JobPosting from '../../Modal/JOB/JobPosting.js';
import Salon from '../../Modal/Salon/Salon.js';
import Candidate from '../../Modal/Candidate/Candidate.js';
import mongoose from 'mongoose';
import Skill from '../../Modal/skill/skill.js';
import SuggestedCandidate from '../../Modal/RequestJobSuggestedCandidate/RequestJobSuggestCandidate.js';
import admin from '../../Utils/firebaseAdmin.js';
import User from '../../Modal/Users/User.js'
import Emp from '../../Modal/Dummaydata/Emp.js';
import fs from 'fs';
import csv from 'csv-parser';
import crypto from 'crypto';
import { importJobPostings } from '../../services/jobPostingImport.service.js';
import { unlock, resolvePrice, grantEntitlement, isExplicitFreePrice } from '../../services/paywallService.js';
import { maskName, maskPhone, maskEmail } from '../../Utils/maskContact.js';
import {
    EMPLOYEE_PROFILE_CONTACT,
    SALON_PROFILE_CONTACT,
    getEmployeeAccess,
    getSalonAccess,
    buildContactLock,
    shapeContact,
    unlockEmployeeProfile,
    unlockSalonProfile,
    employeeProfileExists,
    salonProfileExists,
    unlockEndpointForEmployee,
    unlockEndpointForSalon,
} from '../../services/profileAccess.service.js';
import {
    getSalonQuota,
    consumeFreePost
} from '../../services/jobPostingQuota.service.js';
import { config } from '../../Config/index.js';
import { razorpay } from '../../Config/razorpay.js';
import { Wallet, JobPostingPayment } from '../../models/index.js';
import { withTransaction, isDuplicateKeyError } from '../../core/transaction.js';
import { AppError } from '../../core/errorHandler.js';


// Public listings only show jobs whose posting fee has been paid. Documents
// created before the paywall existed have no `payment_status`; treat those as
// already paid so live listings never disappear during rollout.

const PAID_JOB_CONDITION = {
    $or: [
        { payment_status: 'PAID' },
        { payment_status: { $exists: false } }
    ]
};

// Fields a salon may write. Payment/visibility/promotion fields are never
// accepted from the client.
const JOB_WRITABLE_FIELDS = [
    'job_title',
    'custom_job_title',
    'job_description',
    'gender_preference',
    'required_experience',
    'salary_type',
    'salary_range',
    'job_type',
    'work_timings',
    'working_days',
    'benefits',
    'vacancy_count',
    'contact_person',
    'application_deadline',
    'interview_details'
];

const pickJobFields = (body = {}) => {
    const picked = {};
    for (const field of JOB_WRITABLE_FIELDS) {
        if (body[field] !== undefined) picked[field] = body[field];
    }
    return picked;
};

const buildAddress = (address = {}) => ({
    country: address.country,
    state: address.state,
    city: address.city,
    pincode: address.pincode || '',
    countryIsoCode: address.countryIsoCode || '',
    stateIsoCode: address.stateIsoCode || ''
});

const addressToLocation = (address = {}) =>
    [address.city, address.state, address.country].filter(Boolean).join(', ');

const safeCompare = (actual, expected) => {
    if (typeof actual !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(actual, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const isPaidJob = (job) => !job?.payment_status || job.payment_status === 'PAID';

const createPaymentRecord = async (doc, session) => {
    const [record] = await JobPostingPayment.create([doc], session ? { session } : {});
    return record;
};

const paymentOptions = (job, pricePaise) => ({
    status: isPaidJob(job) ? 'PAID' : (job?.payment_status || 'PENDING'),
    payment_required: !isPaidJob(job),
    amount_paise: Number(pricePaise) || 0,
    currency: 'INR',
    is_published: isPaidJob(job) && job?.is_active !== false,
    methods: ['WALLET', 'RAZORPAY'],
    endpoints: {
        status: `/api/v1/jobpost/${job?._id}/payment`,
        wallet: `/api/v1/jobpost/${job?._id}/payment/wallet`,
        razorpay_order: `/api/v1/jobpost/${job?._id}/payment/order`,
        razorpay_verify: `/api/v1/jobpost/${job?._id}/payment/verify`
    }
});

const walletPaymentDetails = ({ pricePaise, context, paidAt, method }) => {
    const wallet = context?.wallet || null;
    const txn = context?.txn || context?.transaction || null;
    return {
        method,
        amount_paise: pricePaise,
        currency: 'INR',
        status: 'PAID',
        paid_at: paidAt,
        entitlement_id: context?.entitlement?._id || null,
        wallet_id: wallet?._id || wallet?.walletId || null,
        wallet_txn_id: txn?.txnId || null,
        wallet_balance_after: wallet?.balance ?? null
    };
};


export const createJobPosting = async (req, res) => {
    try {
        // Find the salon associated with the current user
        const salon = await Salon.findOne({ user_id: req.user._id });

        if (!salon) {
            return res.status(404).json({
                success: false,
                message: 'Salon not found'
            });
        }

        // Extract skills and other job data from the request body
        const { skills = [], address, ...otherData } = req.body || {};

        // Validate that skills array is not empty
        if (!Array.isArray(skills) || skills.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'At least one skill is required'
            });
        }

        // Validate skill IDs
        const validSkills = await Skill.find({ _id: { $in: skills } });
        const validSkillIds = validSkills.map(skill => skill._id);

        if (validSkillIds.length !== skills.length) {
            return res.status(400).json({
                success: false,
                message: 'Some skill IDs are invalid'
            });
        }

        // Prepare address data (use provided address or fallback to salon's address)
        const jobAddress = address || salon.address;

        if (!jobAddress?.country || !jobAddress?.state || !jobAddress?.city) {
            return res.status(400).json({
                success: false,
                message: 'Address must include country, state, and city'
            });
        }

        // Resolve the posting fee from the paywall (DB catalogue → env default).
        const pricePaise = await resolvePrice({ resourceType: 'JOB_POSTING' });
        console.log(`Resolved job posting price: ${pricePaise} paise for salon ${salon._id}`);
        // A missing/invalid price must never publish a job for free. `0` is only
        // honoured when it is explicitly configured (env or DB catalogue row).
        if (!Number.isInteger(pricePaise) || pricePaise < 0) {
            return res.status(503).json({
                success: false,
                code: 'PRICE_NOT_CONFIGURED',
                message: 'Job posting payment is not configured. Please contact support.'
            });
        }
        if (pricePaise === 0 && !(await isExplicitFreePrice('JOB_POSTING'))) {
            return res.status(503).json({
                success: false,
                code: 'PRICE_NOT_CONFIGURED',
                message: 'Job posting price could not be resolved. Please contact support.'
            });
        }

        const now = new Date();
        const isFree = pricePaise === 0;

        // Only whitelisted fields are copied; clients can never set payment or
        // visibility fields directly.
        const jobData = {
            salon_id: salon._id,
            ...pickJobFields(otherData),
            required_skills: validSkillIds.map(id => new mongoose.Types.ObjectId(id)),
            address: buildAddress(jobAddress),
            location: addressToLocation(jobAddress),
            payment_status: 'PENDING',
            // Hidden until the posting fee is paid (or the free unlock runs).
            is_active: false,
            posted_at: null,
            updates_used: 0,
            max_updates: config.paywall.jobPostingEditLimit,
            payment: {
                method: null,
                amount_paise: pricePaise,
                currency: 'INR',
                status: 'PENDING',
                paid_at: null
            }
        };

        // Create and save job posting
        const jobPosting = new JobPosting(jobData);
        await jobPosting.validate(); // Explicitly validate before saving
        await jobPosting.save();

        // Free postings are activated immediately with a zero-price entitlement.
        if (isFree) {
            await unlock({
                ownerId: salon.user_id,
                resourceType: 'JOB_POSTING',
                resourceId: jobPosting._id,
                pricePaise: 0,
                grantedVia: 'FREE',
                meta: { jobId: String(jobPosting._id), source: 'job_posting_create' },
                extraOnDebit: async (session, context) => {
                    const details = walletPaymentDetails({
                        pricePaise: 0,
                        context,
                        paidAt: now,
                        method: 'FREE'
                    });
                    await createPaymentRecord({
                        job_id: jobPosting._id,
                        salon_id: salon._id,
                        owner_id: salon.user_id,
                        method: 'FREE',
                        amount_paise: 0,
                        currency: 'INR',
                        status: 'PAID',
                        entitlement_id: details.entitlement_id,
                        paid_at: now
                    }, session);
                    await JobPosting.updateOne(
                        { _id: jobPosting._id },
                        {
                            $set: {
                                payment_status: 'PAID',
                                is_active: true,
                                posted_at: now,
                                posted_date: now,
                                payment: details
                            }
                        }
                    ).session(session);
                }
            });
        }

        // Populate skills for frontend
        const populatedJob = await JobPosting.findById(jobPosting._id)
            .populate("required_skills");

        // Free posts are never charged. When the salon still has free posts it
        // can choose between using one and paying the fee.
        const quota = await getSalonQuota(salon._id);
        const canUseFreePost = !isFree && quota.free_remaining > 0;

        let message = 'Job posting created.';
        if (isFree) {
            message = 'Job posting created successfully';
        } else if (canUseFreePost) {
            message = `Job posting created. You have ${quota.free_remaining} free post(s) this month — use one or pay the fee to publish.`;
        } else {
            message = 'Job posting created. Pay the posting fee to publish it.';
        }

        res.status(201).json({
            success: true,
            message,
            data: populatedJob,
            payment_required: !isPaidJob(populatedJob),
            payment: {
                ...paymentOptions(populatedJob, pricePaise),
                options: {
                    use_free: canUseFreePost,
                    pay_wallet: true,
                    pay_razorpay: true
                }
            },
            quota
        });

    } catch (error) {
        console.error('Error creating job posting:', error);
        res.status(500).json({
            success: false,
            message: 'Error creating job posting',
            error: error.message
        });
    }
};

// =======================
// Job posting paywall
// =======================

const sendPaywallError = (res, error, fallbackMessage) => {
    const status = Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599
        ? error.code
        : 500;
    if (status >= 500) console.error(fallbackMessage, error);
    return res.status(status).json({
        success: false,
        message: status >= 500 ? fallbackMessage : error.message,
        ...(error?.data?.code ? { code: error.data.code } : {}),
        ...(status >= 500 ? { error: error.message } : {})
    });
};

// GET /api/v1/jobpost/quota — the salon's monthly free-post allowance.
export const getJobPostingQuota = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id }).select('_id').lean();
        if (!salon) return res.status(404).json({ success: false, message: 'Salon not found' });

        const [quota, pricePaise] = await Promise.all([
            getSalonQuota(salon._id),
            resolvePrice({ resourceType: 'JOB_POSTING' })
        ]);

        return res.status(200).json({
            success: true,
            data: {
                ...quota,
                price_paise: pricePaise,
                currency: 'INR'
            }
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error fetching job posting quota');
    }
};

// GET /api/v1/jobpost/:id/payment — where the salon sees the fee and status.
export const getJobPostingPaymentStatus = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) return res.status(404).json({ success: false, message: 'Salon not found' });

        const job = await JobPosting.findOne({ _id: req.params.id, salon_id: salon._id }).lean();
        if (!job) return res.status(404).json({ success: false, message: 'Job not found or not authorized' });

        const resolvedPrice = await resolvePrice({ resourceType: 'JOB_POSTING' });
        const pricePaise = isPaidJob(job)
            ? Number(job.payment?.amount_paise) || 0
            : resolvedPrice;

        const [wallet, attempts, quota] = await Promise.all([
            Wallet.findOne({ userId: salon.user_id }).lean(),
            JobPostingPayment.find({ job_id: job._id }).sort({ createdAt: -1 }).limit(20).lean(),
            getSalonQuota(salon._id)
        ]);

        res.status(200).json({
            success: true,
            data: {
                job_id: job._id,
                is_published: isPaidJob(job) && job.is_active !== false,
                payment_status: job.payment_status || 'PAID',
                payment: job.payment || null,
                price_paise: pricePaise,
                currency: 'INR',
                methods: ['WALLET', 'RAZORPAY'],
                can_use_free_post: !isPaidJob(job) && quota.free_remaining > 0,
                quota,
                wallet_balance_paise: wallet?.balance ?? 0,
                attempts
            }
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error fetching job payment status');
    }
};

// Shared wallet flow for the single JOB_POSTING fee: resolve the price, debit
// the wallet atomically with the entitlement, record the payment and publish
// the job (plus any extra fields such as the featured promotion). Also repairs
// the job document on non-transactional (standalone Mongo) deployments.
const publishJobPostingWithWallet = async ({ salon, job, source, extraSet = {} }) => {
    const pricePaise = await resolvePrice({ resourceType: 'JOB_POSTING' });

    // Never publish for free because the price could not be resolved.
    if (!Number.isInteger(pricePaise) || pricePaise < 0) {
        throw new AppError(503, 'Job posting payment is not configured. Please contact support.', {
            code: 'PRICE_NOT_CONFIGURED'
        });
    }
    if (pricePaise === 0 && !(await isExplicitFreePrice('JOB_POSTING'))) {
        throw new AppError(503, 'Job posting price could not be resolved. Please contact support.', {
            code: 'PRICE_NOT_CONFIGURED'
        });
    }

    const paidAt = new Date();
    const method = pricePaise > 0 ? 'WALLET' : 'FREE';

    const publishFields = (details) => ({
        payment_status: 'PAID',
        is_active: true,
        posted_at: paidAt,
        posted_date: paidAt,
        payment: details,
        ...extraSet
    });

    const recordFields = (details) => ({
        job_id: job._id,
        salon_id: salon._id,
        owner_id: salon.user_id,
        method: details.method,
        amount_paise: pricePaise,
        currency: 'INR',
        status: 'PAID',
        entitlement_id: details.entitlement_id,
        wallet_id: details.wallet_id,
        wallet_txn_id: details.wallet_txn_id,
        paid_at: paidAt
    });

    const result = await unlock({
        ownerId: salon.user_id,
        resourceType: 'JOB_POSTING',
        resourceId: job._id,
        pricePaise,
        grantedVia: method,
        meta: { jobId: String(job._id), source },
        extraOnDebit: async (session, context) => {
            const details = walletPaymentDetails({ pricePaise, context, paidAt, method });
            await createPaymentRecord(recordFields(details), session);
            await JobPosting.updateOne(
                { _id: job._id, payment_status: { $ne: 'PAID' } },
                { $set: publishFields(details) }
            ).session(session);
        }
    });

    // Standalone Mongo may have committed the debit and entitlement but not the
    // job update. Repair that here so a retry never leaves a paid job hidden.
    let fresh = await JobPosting.findById(job._id);
    if (!isPaidJob(fresh)) {
        const details = {
            method,
            amount_paise: pricePaise,
            currency: 'INR',
            status: 'PAID',
            paid_at: paidAt,
            entitlement_id: result?.entitlement?._id || null,
            wallet_id: result?.wallet?.walletId || null,
            wallet_txn_id: result?.transaction?.txnId || null,
            wallet_balance_after: result?.wallet?.balance ?? null
        };
        await withTransaction(async (session) => {
            const existing = await JobPostingPayment.findOne({ job_id: job._id, status: 'PAID' }).session(session);
            if (!existing) await createPaymentRecord(recordFields(details), session);
            await JobPosting.updateOne(
                { _id: job._id, payment_status: { $ne: 'PAID' } },
                { $set: publishFields(details) }
            ).session(session);
        });
        fresh = await JobPosting.findById(job._id);
    }

    const populated = await JobPosting.findById(job._id).populate('required_skills');
    return { pricePaise, result, populated, paidAt };
};

// POST /api/v1/jobpost/:id/payment/wallet
export const payJobPostingWithWallet = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) return res.status(404).json({ success: false, message: 'Salon not found' });

        const job = await JobPosting.findOne({ _id: req.params.id, salon_id: salon._id });
        if (!job) return res.status(404).json({ success: false, message: 'Job not found or not authorized' });

        if (isPaidJob(job)) {
            const populated = await JobPosting.findById(job._id).populate('required_skills');
            return res.status(200).json({
                success: true,
                alreadyPaid: true,
                message: 'Job posting is already paid',
                data: populated,
                payment: paymentOptions(populated, populated?.payment?.amount_paise || 0)
            });
        }

        const { pricePaise, result, populated } = await publishJobPostingWithWallet({
            salon,
            job,
            source: 'job_posting_wallet'
        });

        return res.status(200).json({
            success: true,
            message: 'Payment successful. Job posting is now live.',
            data: populated,
            payment: paymentOptions(populated, pricePaise),
            wallet: result?.wallet || null
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error paying for job posting');
    }
};

// POST /api/v1/jobpost/:id/payment/free — spend one monthly free post.
export const payJobPostingWithFreePost = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) return res.status(404).json({ success: false, message: 'Salon not found' });

        const job = await JobPosting.findOne({ _id: req.params.id, salon_id: salon._id });
        if (!job) return res.status(404).json({ success: false, message: 'Job not found or not authorized' });

        const respondPaid = async (message) => {
            const populated = await JobPosting.findById(job._id).populate('required_skills');
            const quota = await getSalonQuota(salon._id);
            return res.status(200).json({
                success: true,
                alreadyPaid: true,
                message,
                data: populated,
                payment: paymentOptions(populated, populated?.payment?.amount_paise || 0),
                quota
            });
        };

        if (isPaidJob(job)) {
            return respondPaid('Job posting is already published');
        }

        const paidAt = new Date();
        let alreadyPaid = false;

        await withTransaction(async (session) => {
            // Re-read inside the transaction so a concurrent publish makes this
            // a no-op instead of consuming a second free post.
            const current = await JobPosting.findOne({
                _id: job._id,
                salon_id: salon._id
            }).session(session).lean();

            if (!current) throw new AppError(404, 'Job not found or not authorized');
            if (isPaidJob(current)) {
                alreadyPaid = true;
                return;
            }

            // Throws 409 FREE_QUOTA_EXHAUSTED when the monthly allowance is used.
            await consumeFreePost(salon._id, session);

            const entitlement = await grantEntitlement({
                session,
                ownerId: salon.user_id,
                resourceType: 'JOB_POSTING',
                resourceId: job._id,
                pricePaise: 0,
                grantedVia: 'FREE',
                meta: { jobId: String(job._id), source: 'job_posting_free_quota' }
            });

            await createPaymentRecord({
                job_id: job._id,
                salon_id: salon._id,
                owner_id: salon.user_id,
                method: 'FREE',
                amount_paise: 0,
                currency: 'INR',
                status: 'PAID',
                entitlement_id: entitlement?._id || null,
                paid_at: paidAt
            }, session);

            await JobPosting.updateOne(
                { _id: job._id, payment_status: { $ne: 'PAID' } },
                {
                    $set: {
                        payment_status: 'PAID',
                        is_active: true,
                        posted_at: paidAt,
                        posted_date: paidAt,
                        payment: {
                            method: 'FREE',
                            amount_paise: 0,
                            currency: 'INR',
                            status: 'PAID',
                            paid_at: paidAt,
                            entitlement_id: entitlement?._id || null
                        }
                    }
                }
            ).session(session);
        });

        if (alreadyPaid) return respondPaid('Job posting is already published');

        const populated = await JobPosting.findById(job._id).populate('required_skills');
        const quota = await getSalonQuota(salon._id);

        return res.status(200).json({
            success: true,
            message: 'Free job post used. Your job is now live.',
            data: populated,
            payment: paymentOptions(populated, 0),
            quota
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error using free job post');
    }
};

// POST /api/v1/jobpost/:id/payment/order — create a Razorpay order.
export const createJobPostingPaymentOrder = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) return res.status(404).json({ success: false, message: 'Salon not found' });

        const job = await JobPosting.findOne({ _id: req.params.id, salon_id: salon._id });
        if (!job) return res.status(404).json({ success: false, message: 'Job not found or not authorized' });

        if (isPaidJob(job)) {
            return res.status(409).json({ success: false, message: 'Job posting is already paid' });
        }

        if (!config.razorpay.keyId || !config.razorpay.keySecret) {
            return res.status(503).json({ success: false, message: 'Payment gateway is not configured' });
        }

        const pricePaise = await resolvePrice({ resourceType: 'JOB_POSTING' });
        if (!Number.isInteger(pricePaise) || pricePaise <= 0) {
            return res.status(400).json({
                success: false,
                message: 'This job posting no longer requires payment. Use the wallet endpoint to publish it.'
            });
        }

        // Reuse a recent pending order for the same amount to avoid creating
        // several gateway orders when the user taps pay twice.
        const recent = await JobPostingPayment.findOne({
            job_id: job._id,
            method: 'RAZORPAY',
            status: 'CREATED',
            amount_paise: pricePaise,
            createdAt: { $gte: new Date(Date.now() - 15 * 60 * 1000) }
        }).sort({ createdAt: -1 });

        if (recent?.razorpay_order_id) {
            return res.status(200).json({
                success: true,
                reused: true,
                data: {
                    orderId: recent.razorpay_order_id,
                    amount: recent.amount_paise,
                    currency: recent.currency,
                    key: config.razorpay.keyId,
                    paymentRecordId: recent._id
                }
            });
        }

        const receipt = `job_${String(job._id).slice(-6)}_${Date.now().toString().slice(-6)}`;
        const order = await razorpay.orders.create({
            amount: pricePaise,
            currency: 'INR',
            receipt,
            notes: {
                purpose: 'JOB_POSTING',
                jobId: String(job._id),
                salonId: String(salon._id),
                userId: String(salon.user_id)
            }
        });

        const record = await createPaymentRecord({
            job_id: job._id,
            salon_id: salon._id,
            owner_id: salon.user_id,
            method: 'RAZORPAY',
            amount_paise: pricePaise,
            currency: order.currency || 'INR',
            status: 'CREATED',
            razorpay_order_id: order.id,
            receipt
        });

        return res.status(201).json({
            success: true,
            data: {
                orderId: order.id,
                amount: order.amount || pricePaise,
                currency: order.currency || 'INR',
                key: config.razorpay.keyId,
                paymentRecordId: record._id
            }
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error creating job posting payment order');
    }
};

/**
 * Settle a Razorpay job-posting payment exactly once.
 * Shared by the verify endpoint and the webhook.
 */
export const settleJobPostingRazorpayPayment = async ({ orderId, paymentId, paymentEntity = null }) => {
    const run = async () => withTransaction(async (session) => {
        const record = await JobPostingPayment.findOne({ razorpay_order_id: orderId }).session(session);
        if (!record) throw new AppError(404, 'Job posting payment order not found');

        if (record.status === 'PAID') {
            return { alreadyProcessed: true, record };
        }
        if (!paymentId) throw new AppError(400, 'Payment id is required');

        if (paymentEntity?.order_id && paymentEntity.order_id !== orderId) {
            throw new AppError(400, 'Payment does not belong to this order');
        }
        if (paymentEntity?.amount !== undefined && Number(paymentEntity.amount) !== Number(record.amount_paise)) {
            throw new AppError(400, 'Payment amount does not match the job posting fee');
        }

        const paidAt = new Date();
        record.status = 'PAID';
        record.razorpay_payment_id = paymentId;
        record.paid_at = paidAt;
        if (paymentEntity) record.raw_payload = paymentEntity;

        // Create the entitlement in the same transaction as the activation.
        const entitlement = await grantEntitlement({
            session,
            ownerId: record.owner_id,
            resourceType: 'JOB_POSTING',
            resourceId: record.job_id,
            pricePaise: record.amount_paise,
            grantedVia: 'RAZORPAY',
            externalTxnId: paymentId,
            meta: {
                jobId: String(record.job_id),
                razorpayOrderId: orderId,
                source: 'job_posting_razorpay'
            }
        });

        record.entitlement_id = entitlement?._id || entitlement?.id || null;
        await record.save({ session });

        await JobPosting.updateOne(
            {
                _id: record.job_id,
                $or: [
                    { payment_status: { $ne: 'PAID' } },
                    { payment_status: { $exists: false } }
                ]
            },
            {
                $set: {
                    payment_status: 'PAID',
                    is_active: true,
                    posted_at: paidAt,
                    posted_date: paidAt,
                    payment: {
                        method: 'RAZORPAY',
                        amount_paise: record.amount_paise,
                        currency: record.currency || 'INR',
                        status: 'PAID',
                        paid_at: paidAt,
                        entitlement_id: record.entitlement_id,
                        razorpay_order_id: orderId,
                        razorpay_payment_id: paymentId,
                        receipt: record.receipt || null
                    }
                }
            }
        ).session(session);

        return { alreadyProcessed: false, record };
    });

    try {
        return await run();
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            const fresh = await JobPostingPayment.findOne({ razorpay_order_id: orderId }).lean();
            if (fresh?.status === 'PAID') return { alreadyProcessed: true, record: fresh };
        }
        throw error;
    }
};

// POST /api/v1/jobpost/:id/payment/verify
export const verifyJobPostingPayment = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) return res.status(404).json({ success: false, message: 'Salon not found' });

        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ success: false, message: 'Payment details are incomplete' });
        }

        const record = await JobPostingPayment.findOne({
            razorpay_order_id,
            job_id: req.params.id,
            owner_id: salon.user_id
        });
        if (!record) {
            return res.status(404).json({ success: false, message: 'Job posting payment order not found' });
        }

        const jobBefore = await JobPosting.findById(record.job_id).lean();
        if (isPaidJob(jobBefore) && jobBefore.payment?.razorpay_order_id !== razorpay_order_id) {
            return res.status(409).json({
                success: false,
                message: 'This job posting was already paid by another order. Please contact support for a refund.'
            });
        }

        const expected = crypto
            .createHmac('sha256', config.razorpay.keySecret || '')
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest('hex');

        if (!safeCompare(razorpay_signature, expected)) {
            return res.status(400).json({ success: false, message: 'Invalid payment signature' });
        }

        // Best-effort check with Razorpay; the signature is the source of truth.
        let paymentEntity = null;
        try {
            if (config.razorpay.keySecret) {
                paymentEntity = await razorpay.payments.fetch(razorpay_payment_id);
                if (paymentEntity?.order_id && paymentEntity.order_id !== razorpay_order_id) {
                    return res.status(400).json({ success: false, message: 'Payment does not belong to this order' });
                }
                if (paymentEntity?.status && !['captured', 'authorized'].includes(paymentEntity.status)) {
                    return res.status(400).json({ success: false, message: `Payment is ${paymentEntity.status}` });
                }
            }
        } catch (error) {
            console.warn('Could not fetch Razorpay payment; continuing with signature check:', error.message);
        }

        const result = await settleJobPostingRazorpayPayment({
            orderId: razorpay_order_id,
            paymentId: razorpay_payment_id,
            paymentEntity
        });

        const populated = await JobPosting.findById(record.job_id).populate('required_skills');
        return res.status(200).json({
            success: true,
            alreadyProcessed: Boolean(result.alreadyProcessed),
            message: 'Payment verified. Job posting is now live.',
            data: populated,
            payment: paymentOptions(populated, populated?.payment?.amount_paise || record.amount_paise)
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error verifying job posting payment');
    }
};

// POST /api/v1/jobpost/payment/webhook — Razorpay webhook for job postings.
export const jobPostingPaymentWebhook = async (req, res) => {
    try {
        const secret = config.razorpay.webhookSecret;
        if (!secret) {
            console.error('Job posting webhook secret is not configured');
            return res.status(500).json({ status: 'error', message: 'Webhook secret not configured' });
        }

        const rawBody = req.rawBody
            ? Buffer.from(req.rawBody).toString('utf8')
            : (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})));

        const signature = req.headers['x-razorpay-signature'];
        const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
        if (!safeCompare(signature, expected)) {
            return res.status(400).json({ status: 'error', message: 'Invalid webhook signature' });
        }

        let payload;
        try {
            payload = JSON.parse(rawBody || '{}');
        } catch {
            return res.status(400).json({ status: 'error', message: 'Invalid webhook body' });
        }

        const event = payload.event;
        const payment = payload?.payload?.payment?.entity;

        if (event === 'payment.captured' && payment?.order_id) {
            const record = await JobPostingPayment.findOne({ razorpay_order_id: payment.order_id }).lean();
            if (record) {
                await settleJobPostingRazorpayPayment({
                    orderId: payment.order_id,
                    paymentId: payment.id,
                    paymentEntity: payment
                });
            }
        } else if (event === 'payment.failed' && payment?.order_id) {
            await JobPostingPayment.updateOne(
                { razorpay_order_id: payment.order_id, status: 'CREATED' },
                {
                    $set: {
                        status: 'FAILED',
                        failure_reason: payment.error_description || 'Payment failed',
                        raw_payload: payment
                    }
                }
            );
        }

        return res.status(200).json({ status: 'ok' });
    } catch (error) {
        console.error('JOB_POSTING_WEBHOOK_ERROR:', error);
        return res.status(500).json({ status: 'error' });
    }
};

// Bulk upload job postings for the logged-in (claimed) salon.
export const bulkUploadJobPostings = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const salon = await Salon.findOne({ user_id: req.user._id });

        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        // Legacy salons created before the claim flag existed belong to their
        // owning user already, so treat them as claimed.
        const isClaimed =
            salon.is_claimed === true ||
            (salon.is_claimed === undefined && !req.user.imported);

        if (!isClaimed) {
            return res.status(403).json({
                success: false,
                message: 'Claim your business with OTP before uploading jobs',
            });
        }

        const rows = [];

        await new Promise((resolve, reject) => {
            fs.createReadStream(req.file.path)
                .pipe(csv())
                .on('data', (row) => rows.push(row))
                .on('end', resolve)
                .on('error', reject);
        });

        if (rows.length === 0) {
            return res.status(400).json({ success: false, message: 'CSV file is empty' });
        }

        const summary = await importJobPostings(rows, {
            forcedSalon: salon,
            source: 'owner-csv',
            // Each row uses one monthly free post if available; the rest become
            // unpaid drafts that must be paid before they go live.
            quotaMode: 'consume',
        });

        if (summary.jobsCreated === 0 && summary.errors.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'No valid rows to insert',
                ...summary,
            });
        }

        const message = summary.pendingPayment > 0
            ? `${summary.jobsCreated - summary.pendingPayment} job posting(s) published; ${summary.pendingPayment} draft(s) need payment before they go live.`
            : 'Job postings uploaded successfully';

        return res.status(200).json({
            success: true,
            message,
            ...summary,
        });
    } catch (error) {
        console.error('Bulk upload job postings error:', error);
        return res.status(500).json({
            success: false,
            message: 'Error uploading job postings',
            error: error.message,
        });
    } finally {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    }
};

export const getCandidateRequests = async (req, res) => {
    try {
        // Find candidate profile for logged-in user
        const candidate = await Candidate.findOne({ user_id: req.user._id });
        if (!candidate) {
            return res.status(404).json({
                success: false,
                message: "Candidate profile not found."
            });
        }

        // Fetch all requests with job details
        const requests = await SuggestedCandidate.find({ candidate_id: candidate._id })
            .populate({
                path: "job_id",
                select: "job_title location salary_range",
                populate: {
                    path: "salon_id",
                    select: "salon_name brand_name image_path contact_number whatsapp_number email instagram_link facebook_link youtube_link"
                }
            })
            .sort({ createdAt: -1 });

        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        const data = await Promise.all(
            requests.map(async (request) => {
                const doc = request.toObject();
                const salon = doc.job_id?.salon_id;

                if (salon && typeof salon === 'object') {
                    const { access, lock } = await buildSalonViewerContact({
                        viewerId: req.user._id,
                        salonId: salon._id,
                        pricePaise,
                    });
                    const contact = shapeContact({
                        isUnlocked: access.isUnlocked,
                        phone: salon.contact_number || salon.whatsapp_number,
                        email: salon.email,
                        socialLinks: salonSocialLinks(salon),
                    });

                    doc.job_id = {
                        ...(doc.job_id || {}),
                        salon_id: {
                            ...salon,
                            ...salonRawSocialFields(salon, access.isUnlocked),
                            salon_name: access.isUnlocked
                                ? (salon.salon_name || '')
                                : maskName(salon.salon_name || ''),
                            contact_number: contact.phone,
                            whatsapp_number: access.isUnlocked
                                ? (salon.whatsapp_number || '')
                                : maskPhone(salon.whatsapp_number || ''),
                            email: contact.email,
                            social_links: contact.social_links,
                        },
                        contact_lock: lock,
                    };
                }

                return doc;
            })
        );

        // Count total requests
        const totalRequests = data.length;

        // Count by status
        const statusCounts = {
            pending: requests.filter(r => r.status === "Pending").length,
            accepted: requests.filter(r => r.status === "Accepted").length,
            rejected: requests.filter(r => r.status === "Rejected").length
        };

        res.status(200).json({
            success: true,
            candidate_id: candidate._id,
            totalRequests,
            statusCounts,
            requests: data
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Error fetching candidate requests",
            error: error.message
        });
    }
};

export const getSuggestedCandidates = async (req, res) => {
    try {
        // Find the salon for the logged-in user
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        // Find the latest active job posting from this salon
        const latestJob = await JobPosting.findOne({
            salon_id: salon._id,
            is_active: true
        }).sort({ createdAt: -1 }).lean();

        if (!latestJob) {
            return res.status(404).json({
                success: false,
                message: 'No active job postings found for this salon'
            });
        }

        // Destructure relevant fields with defaults
        const {
            required_skills = [],
            address: jobAddress,
            gender_preference = 'Any',
            salary_range = { min: 0, max: 0 },
            job_type
        } = latestJob;

        // Validate job has required address information
        if (!jobAddress?.country || !jobAddress?.state) {
            return res.status(400).json({
                success: false,
                message: 'Job posting is missing required location information'
            });
        }

        // Build base query with address matching
        const query = {
            available_for_join: true,
            'expected_salary.min': { $lte: salary_range.max * 1.1 }, // 10% buffer
            'expected_salary.max': { $gte: salary_range.min * 0.9 }  // 10% buffer
        };

        // Handle location preferences
        if (jobAddress.country === 'India') {
            // For jobs in India, exclude candidates only looking outside India
            query.looking_job_location = { $ne: 'outside_india' };
            query.$or = [
                { 'address.state': jobAddress.state },
                { preferred_locations: jobAddress.state }
            ];

            // Optional: Add city matching if needed
            if (jobAddress.city) {
                query['address.city'] = jobAddress.city;
            }
        } else {
            // For jobs outside India, only show candidates looking outside India or both
            query.looking_job_location = { $in: ['outside_india', 'both'] };
            // Also check preferred_locations if specified
            if (jobAddress.country) {
                query.$or = [
                    { preferred_locations: jobAddress.country },
                    { preferred_locations: { $exists: false } }
                ];
            }
        }

        // Skill matching - candidates must have ALL required skills
        if (required_skills.length > 0) {
            query.skills = { $all: required_skills };
        }

        // Gender filter
        if (gender_preference !== 'Any') {
            query.gender = gender_preference.toLowerCase();
        }

        // Job type filter (if candidate schema has job_preference field)
        if (job_type) {
            query.job_preference = job_type;
        }

        // Find candidates matching the base criteria
        const candidates = await Candidate.find(query)
            .populate('skills')
            .lean();

        // Calculate matching score for each candidate (without experience consideration)
        const scoredCandidates = candidates.map(candidate => {
            const score = calculateMatchScore(candidate, latestJob);
            return { ...candidate, matchScore: score };
        });

        // Sort by match score (highest first)
        scoredCandidates.sort((a, b) => b.matchScore - a.matchScore);

        const pricePaise = await resolvePrice({ resourceType: EMPLOYEE_PROFILE_CONTACT });
        const data = await Promise.all(
            scoredCandidates.map(async (candidate) => {
                const { access, lock, contact } = await buildEmployeeContact({
                    viewerId: req.user._id,
                    candidate,
                    pricePaise,
                });

                return {
                    ...candidate,
                    name: access.isUnlocked ? (candidate.name || '') : maskName(candidate.name),
                    contact_no: contact.phone,
                    whatsapp_number: contact.phone,
                    email: contact.email,
                    portfolio_links: contact.social_links,
                    is_unlocked: access.isUnlocked,
                    ...lock,
                };
            })
        );

        return res.status(200).json({
            success: true,
            message: 'Suggested candidates fetched successfully',
            data,
            job: latestJob
        });

    } catch (error) {
        console.error('Error fetching suggested candidates:', error);
        return res.status(500).json({
            success: false,
            message: 'Error fetching suggested candidates',
            error: error.message
        });
    }
};

// Helper function to calculate comprehensive match score (0-100)
function calculateMatchScore(candidate, job) {
    let score = 0;

    // 1. Skill Matching (50% weight - increased from 40% since we removed experience)
    if (job.required_skills?.length > 0) {
        const matchedSkills = candidate.skills.filter(skill =>
            job.required_skills.includes(skill._id.toString())
        ).length;
        score += (matchedSkills / job.required_skills.length) * 50;
    }

    // 2. Location Matching (30% weight)
    if (job.address.country === 'India') {
        // For jobs in India
        if (candidate.address?.state === job.address.state) {
            score += 20; // base score for state match

            // Bonus for city match if available
            if (job.address?.city && candidate.address?.city === job.address.city) {
                score += 10;
            }
        } else if (candidate.preferred_locations?.includes(job.address.state)) {
            score += 15; // slightly less for preferred location match
        }
    } else {
        // For jobs outside India
        if (candidate.preferred_locations?.includes(job.address.country)) {
            score += 30; // full points for matching preferred country
        } else if (candidate.looking_job_location === 'outside_india' || candidate.looking_job_location === 'both') {
            score += 20; // base score for being open to outside India
        }
    }

    // 3. Salary Compatibility (20% weight)
    const candidateMidSalary = (candidate.expected_salary.min + candidate.expected_salary.max) / 2;
    const jobMidSalary = (job.salary_range.min + job.salary_range.max) / 2;

    if (jobMidSalary > 0) { // only calculate if salary is specified
        const salaryRatio = Math.min(candidateMidSalary, jobMidSalary) / Math.max(candidateMidSalary, jobMidSalary);
        score += salaryRatio * 20;
    } else {
        score += 20; // full points if no salary specified in job
    }

    return Math.min(Math.round(score), 100); // Cap at 100
}


export const RequestForJobToSuggestedCandidates = async (req, res) => {
    try {
        const { candidateId, jobid } = req.body;

        // Find salon linked with logged-in user
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        // Find job and validate ownership
        const job = await JobPosting.findById(jobid)
            .populate('salon_id', 'salon_name brand_name image_path location contact_number');

        if (!job || job.salon_id._id.toString() !== salon._id.toString()) {
            return res.status(404).json({ success: false, message: 'Job not found or not authorized' });
        }

        // Ensure job is active
        if (!job.is_active) {
            return res.status(400).json({ success: false, message: 'Job posting is closed' });
        }

        // Check candidate in both models (Candidate or Emp as fallback)
        let candidate = await Candidate.findById(candidateId);
        let isDummy = false;

        if (!candidate) {
            candidate = await Emp.findById(candidateId);
            isDummy = true;
        }

        if (!candidate) {
            return res.status(404).json({ success: false, message: 'Candidate not found' });
        }

        // Prevent duplicate application
        const existingApplication = await SuggestedCandidate.findOne({
            candidate_id: candidate._id,
            job_id: job._id
        });

        if (existingApplication) {
            return res.status(400).json({ success: false, message: 'Candidate has already applied for this job' });
        }

        // Create new application
        const application = new SuggestedCandidate({
            candidate_id: candidate._id,
            job_id: job._id,
            candidate_name: candidate.name,
            status: isDummy ? 'Accepted' : 'Pending'
        });

        await application.save();

        return res.status(201).json({
            success: true,
            message: 'Job application created successfully',
            data: application
        });

        // 🔔 Notification (optional)
        // if (candidate.devicetoken) {
        //   const title = `${job.salon_id.salon_name} has a new job application request`;
        //   const message = `You have a new job application request for the position: ${job.job_title}. Please check your dashboard for details.`;
        //   await sendNotification(candidate._id, job._id, title, message);
        // }

    } catch (error) {
        console.error('Error requesting job to candidate:', error);
        return res.status(500).json({
            success: false,
            message: 'Error requesting job to candidate',
            error: error.message
        });
    }
};

export const getAllJobPostings = async (req, res) => {
    try {
        const {
            page = 1,
            limit = 10,
            search,
            job_title,
            country,
            state,
            city,
            gender_preference,
            salary_min,
            salary_max,
            job_type,
            required_experience
        } = req.query;

        const query = { is_active: true };

        // Search filter
        if (search) {
            query.$or = [
                { job_title: { $regex: search, $options: 'i' } },
                { job_description: { $regex: search, $options: 'i' } },
                { 'custom_job_title': { $regex: search, $options: 'i' } },
                { 'address.city': { $regex: search, $options: 'i' } }
            ];
        }

        // Job title filter
        if (job_title) query.job_title = job_title;

        // Location filters
        if (country) query['address.country'] = country;
        if (state) query['address.state'] = state;
        if (city) query['address.city'] = city;

        // Other filters
        if (gender_preference) query.gender_preference = gender_preference;
        if (job_type) query.job_type = job_type;
        if (required_experience) query.required_experience = required_experience;

        // Salary range filter
        if (salary_min || salary_max) {
            query.$and = [];
            if (salary_min) query.$and.push({ 'salary_range.max': { $gte: parseInt(salary_min) } });
            if (salary_max) query.$and.push({ 'salary_range.min': { $lte: parseInt(salary_max) } });
        }

        // Public listings only expose jobs whose posting fee has been paid.
        query.$and = [...(query.$and || []), PAID_JOB_CONDITION];

        // Calculate pagination values
        const pageNumber = parseInt(page);
        const pageSize = parseInt(limit);
        const skip = (pageNumber - 1) * pageSize;

        // Get total count for pagination info
        const total = await JobPosting.countDocuments(query);

        // Get paginated results with salon details
        const jobs = await JobPosting.find(query)
            // Payment transaction ids are private to the owning salon.
            .select('-payment -edit_history -updates_used -max_updates')
            .populate(
                'salon_id',
                'salon_name brand_name image_path address contact_number whatsapp_number email instagram_link facebook_link youtube_link'
            )
            .populate('required_skills')
            // Active paid promotions rank above organic listings.
            .sort({ is_featured: -1, posted_date: -1 })
            .skip(skip)
            .limit(pageSize);

        const viewerId = req.user?._id || null;
        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        const data = await Promise.all(
            jobs.map(async (jobDoc) => {
                const job = jobDoc.toObject();
                const salonDoc = job.salon_id && typeof job.salon_id === 'object' ? job.salon_id : null;
                const salonId = salonDoc?._id || job.salon_id || null;

                const { access, lock } = await buildSalonViewerContact({
                    viewerId,
                    salonId,
                    pricePaise,
                });

                if (salonDoc) {
                    const contact = shapeContact({
                        isUnlocked: access.isUnlocked,
                        phone: salonDoc.contact_number || salonDoc.whatsapp_number,
                        email: salonDoc.email,
                        socialLinks: salonSocialLinks(salonDoc),
                    });
                    job.salon_id = {
                        ...salonDoc,
                        ...salonRawSocialFields(salonDoc, access.isUnlocked),
                        contact_number: contact.phone,
                        whatsapp_number: access.isUnlocked
                            ? (salonDoc.whatsapp_number || '')
                            : maskPhone(salonDoc.whatsapp_number || ''),
                        email: contact.email,
                        social_links: contact.social_links,
                    };
                }

                if (job.contact_person && typeof job.contact_person === 'object') {
                    job.contact_person = {
                        ...job.contact_person,
                        phone: access.isUnlocked
                            ? (job.contact_person.phone || '')
                            : maskPhone(job.contact_person.phone || ''),
                        email: access.isUnlocked
                            ? (job.contact_person.email || '')
                            : maskEmail(job.contact_person.email || ''),
                    };
                }

                job.is_contact_unlocked = access.isUnlocked;
                job.contact_lock = lock;
                return job;
            })
        );

        res.status(200).json({
            success: true,
            data,
            total,
            pages: Math.ceil(total / pageSize),
            currentPage: pageNumber
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching job postings',
            error: error.message
        });
    }
};

// Get personalized recommended jobs for candidate
export const getRecommendedJobs = async (req, res) => {
    try {
        const { page = 1, limit = 10 } = req.query;
        const pageNumber = parseInt(page);
        const pageSize = parseInt(limit);
        const skip = (pageNumber - 1) * pageSize;

        // Get candidate profile with populated skills
        const candidate = await Candidate.findOne({ user_id: req.user._id })
            .populate('skills')
            .lean();

        if (!candidate) {
            return res.status(404).json({ success: false, message: 'Candidate profile not found' });
        }

        // Check if candidate is only looking for jobs outside India
        if (candidate.looking_job_location === 'outside_india') {
            return res.status(200).json({
                success: true,
                message: 'Our team will connect with you for international opportunities',
                data: [],
                total: 0,
                pages: 0,
                currentPage: 1
            });
        }

        // Base query filters
        const baseQuery = {
            is_active: true,
            $or: [
                { gender_preference: 'Any' },
                { gender_preference: candidate.gender.charAt(0).toUpperCase() + candidate.gender.slice(1) }
            ],
            'expected_salary.min': { $lte: candidate.expected_salary.max * 1.2 }, // 20% buffer
            'expected_salary.max': { $gte: candidate.expected_salary.min * 0.8 }   // 20% buffer
        };

        // Handle location preferences
        if (candidate.looking_job_location === 'india' || candidate.looking_job_location === '') {
            // For candidates looking in India or unspecified
            baseQuery.$or = [
                { 'address.country': candidate.address.country },
                { 'address.country': { $exists: false } }
            ];

            baseQuery.$and = [
                {
                    $or: [
                        { 'address.state': candidate.address.state },
                        { 'address.state': { $in: candidate.preferred_locations } }
                    ]
                }
            ];

            // Optional city filter
            if (candidate.address.city) {
                baseQuery['address.city'] = candidate.address.city;
            }
        } else if (candidate.looking_job_location === 'both') {
            // For candidates open to both India and international
            baseQuery.$or = [
                {
                    'address.country': candidate.address.country,
                    $or: [
                        { 'address.state': candidate.address.state },
                        { 'address.state': { $in: candidate.preferred_locations } }
                    ]
                },
                {
                    'address.country': { $ne: candidate.address.country },
                    'address.country': { $in: candidate.preferred_locations }
                }
            ];
        }

        // Get all potential jobs that match base criteria
        baseQuery.$and = [...(baseQuery.$and || []), PAID_JOB_CONDITION];

        const potentialJobs = await JobPosting.find(baseQuery)
            .select('-payment -edit_history -updates_used -max_updates')
            .populate('salon_id', 'salon_name brand_name image_path address')
            .populate('required_skills')
            .lean();

        // Calculate match score for each job
        const scoredJobs = potentialJobs.map(job => {
            const score = calculateJobMatchScore(candidate, job);
            return { ...job, matchScore: score };
        });

        // Sort by match score (highest first)
        scoredJobs.sort((a, b) => b.matchScore - a.matchScore);

        // Paginate results
        const paginatedJobs = scoredJobs.slice(skip, skip + pageSize);

        const viewerId = req.user?._id || null;
        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        const data = await Promise.all(
            paginatedJobs.map(async (job) => {
                const salonDoc = job.salon_id && typeof job.salon_id === 'object' ? job.salon_id : null;
                const salonId = salonDoc?._id || job.salon_id || null;
                const { access, lock } = await buildSalonViewerContact({ viewerId, salonId, pricePaise });
                const result = { ...job };

                if (salonDoc) {
                    const contact = shapeContact({
                        isUnlocked: access.isUnlocked,
                        phone: salonDoc.contact_number || salonDoc.whatsapp_number,
                        email: salonDoc.email,
                        socialLinks: salonSocialLinks(salonDoc),
                    });
                    result.salon_id = {
                        ...salonDoc,
                        ...salonRawSocialFields(salonDoc, access.isUnlocked),
                        contact_number: contact.phone,
                        whatsapp_number: access.isUnlocked
                            ? (salonDoc.whatsapp_number || '')
                            : maskPhone(salonDoc.whatsapp_number || ''),
                        email: contact.email,
                        social_links: contact.social_links,
                    };
                }

                if (result.contact_person && typeof result.contact_person === 'object') {
                    result.contact_person = {
                        ...result.contact_person,
                        phone: access.isUnlocked
                            ? (result.contact_person.phone || '')
                            : maskPhone(result.contact_person.phone || ''),
                        email: access.isUnlocked
                            ? (result.contact_person.email || '')
                            : maskEmail(result.contact_person.email || ''),
                    };
                }

                result.is_contact_unlocked = access.isUnlocked;
                result.contact_lock = lock;
                return result;
            })
        );

        res.status(200).json({
            success: true,
            data,
            total: scoredJobs.length,
            pages: Math.ceil(scoredJobs.length / pageSize),
            currentPage: pageNumber
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching recommended jobs',
            error: error.message
        });
    }
};

// Calculate job match score (0-100)
function calculateJobMatchScore(candidate, job) {
    let score = 0;

    // 1. Skill Matching (40% weight)
    if (job.required_skills?.length > 0 && candidate.skills?.length > 0) {
        const candidateSkillIds = candidate.skills.map(s => s._id.toString());
        const matchedSkills = job.required_skills.filter(skill =>
            candidateSkillIds.includes(skill._id.toString())
        ).length;
        score += (matchedSkills / job.required_skills.length) * 40;
    }

    // 2. Location Matching (30% weight)
    if (job.address.country === candidate.address.country) {
        // For jobs in same country
        if (job.address.state === candidate.address.state) {
            score += 20; // base score for state match

            // Bonus for city match
            if (job.address.city && candidate.address.city === job.address.city) {
                score += 10;
            }
        } else if (candidate.preferred_locations?.includes(job.address.state)) {
            score += 15; // slightly less for preferred location match
        }
    } else {
        // For international jobs
        if (candidate.preferred_locations?.includes(job.address.country)) {
            score += 30; // full points for matching preferred country
        } else if (candidate.looking_job_location === 'both') {
            score += 20; // base score for being open to international
        }
    }

    // 3. Salary Compatibility (20% weight)
    const candidateMidSalary = (candidate.expected_salary.min + candidate.expected_salary.max) / 2;
    const jobMidSalary = (job.salary_range.min + job.salary_range.max) / 2;

    if (jobMidSalary > 0 && candidateMidSalary > 0) {
        const salaryRatio = Math.min(candidateMidSalary, jobMidSalary) / Math.max(candidateMidSalary, jobMidSalary);
        score += salaryRatio * 20;
    } else {
        score += 20; // full points if salary not specified
    }

    // 4. Job Type Preference (10% weight)
    if (job.job_type && candidate.job_preference === job.job_type) {
        score += 10;
    }

    return Math.min(Math.round(score), 100); // Cap at 100
}


// Get Job Posting by ID
export const getJobPostingById = async (req, res) => {
    try {
        const job = await JobPosting.findById(req.params.id)
            .populate(
                'salon_id',
                'salon_name brand_name image_path location contact_number whatsapp_number email instagram_link facebook_link youtube_link'
            )
            .populate('required_skills', 'skill_id skill_name');

        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }

        const salon = await Salon.findOne({ user_id: req.user?._id }).select('_id').lean();
        const ownerSalonId = job.salon_id?._id || job.salon_id;
        const isOwner = Boolean(salon && String(salon._id) === String(ownerSalonId));

        // Unpaid drafts are only visible to the salon that owns them.
        if (!isPaidJob(job) && !isOwner) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }

        // Payment transaction ids and edit history stay private to the owner.
        if (!isOwner) {
            job.payment = undefined;
            job.edit_history = undefined;
            job.updates_used = undefined;
            job.max_updates = undefined;
        }

        // Owners always see their own contact details. Everyone else must
        // unlock the salon profile first.
        const pricePaise = isOwner
            ? 0
            : await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        const { access, lock } = isOwner
            ? {
                access: { isUnlocked: true, entitlement: null },
                lock: await buildContactLock({
                    resourceType: SALON_PROFILE_CONTACT,
                    resourceId: ownerSalonId,
                    isUnlocked: true,
                }),
            }
            : await buildSalonViewerContact({
                viewerId: req.user?._id || null,
                salonId: ownerSalonId,
                pricePaise,
            });

        const data = job.toObject();
        const salonDoc = data.salon_id && typeof data.salon_id === 'object' ? data.salon_id : null;

        if (salonDoc) {
            const contact = shapeContact({
                isUnlocked: access.isUnlocked,
                phone: salonDoc.contact_number || salonDoc.whatsapp_number,
                email: salonDoc.email,
                socialLinks: salonSocialLinks(salonDoc),
            });
            data.salon_id = {
                ...salonDoc,
                ...salonRawSocialFields(salonDoc, access.isUnlocked),
                contact_number: contact.phone,
                whatsapp_number: access.isUnlocked
                    ? (salonDoc.whatsapp_number || '')
                    : maskPhone(salonDoc.whatsapp_number || ''),
                email: contact.email,
                social_links: contact.social_links,
            };
        }

        if (data.contact_person && typeof data.contact_person === 'object') {
            data.contact_person = {
                ...data.contact_person,
                phone: access.isUnlocked
                    ? (data.contact_person.phone || '')
                    : maskPhone(data.contact_person.phone || ''),
                email: access.isUnlocked
                    ? (data.contact_person.email || '')
                    : maskEmail(data.contact_person.email || ''),
            };
        }

        data.is_contact_unlocked = access.isUnlocked;
        data.contact_lock = lock;

        res.status(200).json({ success: true, data });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching job',
            error: error.message
        });
    }
};

// Update Job Posting (paid jobs may be edited only a limited number of times)
export const updateJobPosting = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const job = await JobPosting.findOne({ _id: req.params.id, salon_id: salon._id });
        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found or not authorized' });
        }

        // Editing is a paid feature: the posting fee must be settled first.
        if (!isPaidJob(job)) {
            return res.status(402).json({
                success: false,
                code: 'PAYMENT_REQUIRED',
                message: 'Pay the job posting fee before editing this job.'
            });
        }

        const updates = pickJobFields(req.body || {});

        // Skills are validated separately because they reference the Skill model.
        if (req.body?.required_skills !== undefined) {
            const skills = req.body.required_skills;
            if (!Array.isArray(skills) || skills.length === 0) {
                return res.status(400).json({ success: false, message: 'At least one skill is required' });
            }
            const validSkills = await Skill.find({ _id: { $in: skills } });
            if (validSkills.length !== skills.length) {
                return res.status(400).json({ success: false, message: 'Some skill IDs are invalid' });
            }
            updates.required_skills = validSkills.map(skill => new mongoose.Types.ObjectId(skill._id));
        }

        // Keep the address/location pair consistent when the address changes.
        if (req.body?.address !== undefined) {
            const address = req.body.address || {};
            if (!address.country || !address.state || !address.city) {
                return res.status(400).json({
                    success: false,
                    message: 'Address must include country, state, and city'
                });
            }
            updates.address = buildAddress(address);
            updates.location = addressToLocation(address);
        }

        const changedFields = Object.keys(updates);
        if (changedFields.length === 0) {
            return res.status(400).json({ success: false, message: 'No valid fields to update' });
        }

        const before = {};
        for (const field of changedFields) before[field] = job.get(field);

        const maxUpdates = Number.isFinite(job.max_updates)
            ? job.max_updates
            : config.paywall.jobPostingEditLimit;

        // Atomic guard: only the first edit wins, even under concurrent requests.
        const updated = await JobPosting.findOneAndUpdate(
            {
                _id: job._id,
                salon_id: salon._id,
                $and: [
                    PAID_JOB_CONDITION,
                    {
                        $or: [
                            { updates_used: { $lt: maxUpdates } },
                            { updates_used: { $exists: false } }
                        ]
                    }
                ]
            },
            {
                $set: updates,
                $inc: { updates_used: 1 },
                $push: {
                    edit_history: {
                        changed_at: new Date(),
                        changed_fields: changedFields,
                        before
                    }
                }
            },
            { new: true, runValidators: true }
        ).populate('required_skills');

        if (!updated) {
            const fresh = await JobPosting.findById(job._id).select('updates_used max_updates payment_status');
            if (!fresh) {
                return res.status(404).json({ success: false, message: 'Job not found or not authorized' });
            }
            if (!isPaidJob(fresh)) {
                return res.status(402).json({
                    success: false,
                    code: 'PAYMENT_REQUIRED',
                    message: 'Pay the job posting fee before editing this job.'
                });
            }
            return res.status(409).json({
                success: false,
                code: 'EDIT_LIMIT_REACHED',
                message: 'This job can be edited only once after payment.',
                updates_used: fresh.updates_used || 0,
                max_updates: fresh.max_updates ?? maxUpdates
            });
        }

        res.status(200).json({
            success: true,
            message: 'Job updated successfully',
            data: updated,
            updates_used: updated.updates_used,
            max_updates: updated.max_updates,
            updates_remaining: Math.max(0, (updated.max_updates ?? 0) - (updated.updates_used || 0))
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error updating job',
            error: error.message
        });
    }
};

// Close Job Posting
export const closeJobPosting = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const job = await JobPosting.findOneAndUpdate(
            { _id: req.params.id, salon_id: salon._id },
            { is_active: false },
            { new: true }
        );

        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found or not authorized' });
        }

        res.status(200).json({ success: true, message: 'job closed', data: job });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error closing job',
            error: error.message
        });
    }
};


// Feature a job posting (single JOB_POSTING payment: publish + promote).
export const featureJobPosting = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const job = await JobPosting.findOne({ _id: req.params.id, salon_id: salon._id });
        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found or not authorized' });
        }

        // One payment only: an already published job is never charged again.
        if (isPaidJob(job)) {
            const populated = await JobPosting.findById(job._id).populate('required_skills');
            return res.status(200).json({
                success: true,
                alreadyPaid: true,
                message: 'Job posting is already published',
                data: populated,
                payment: paymentOptions(populated, populated?.payment?.amount_paise || 0)
            });
        }

        const days = Math.min(
            Math.max(parseInt(req.body?.days, 10) || config.paywall.featuredJobDays, 1),
            365
        );
        const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

        const { pricePaise, result, populated } = await publishJobPostingWithWallet({
            salon,
            job,
            source: 'job_posting_feature',
            extraSet: { is_featured: true, featured_until: expiresAt }
        });

        return res.json({
            success: true,
            message: 'Payment successful. Job posting is now live and featured.',
            data: {
                ...(typeof populated.toObject === 'function' ? populated.toObject() : populated),
                is_featured: true,
                featured_until: expiresAt
            },
            payment: paymentOptions(populated, pricePaise),
            wallet: result?.wallet || null
        });
    } catch (error) {
        return sendPaywallError(res, error, 'Error paying for job posting');
    }
};

export const getAllJobPost = async (req, res) => {
    try {

        const jobs = await JobPosting.find({})
            .populate('required_skills')
            .sort({ posted_date: -1 });
        res.status(200).json({ success: true, data: jobs });
    }
    catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching job postings',
            error: error.message
        });

    }
}







// =======================
// Utility functions
// =======================
const salonSocialLinks = (salon = {}) =>
    [
        salon.instagram_link && { platform: 'instagram', url: salon.instagram_link },
        salon.facebook_link && { platform: 'facebook', url: salon.facebook_link },
        salon.youtube_link && { platform: 'youtube', url: salon.youtube_link },
    ].filter(Boolean);

// Raw social columns must be blanked while locked, otherwise the spread of the
// salon document would leak the very links we masked in `social_links`.
const salonRawSocialFields = (salon = {}, unlocked = false) => ({
    instagram_link: unlocked ? (salon.instagram_link || '') : '',
    facebook_link: unlocked ? (salon.facebook_link || '') : '',
    youtube_link: unlocked ? (salon.youtube_link || '') : '',
});

// Build the masked/unmasked salon contact payload for an employee viewer.
const buildSalonViewerContact = async ({ viewerId, salonId, pricePaise }) => {
    const access = viewerId && salonId
        ? await getSalonAccess({ viewerId, salonId })
        : { isUnlocked: false, entitlement: null };

    const lock = await buildContactLock({
        resourceType: SALON_PROFILE_CONTACT,
        resourceId: salonId || 'unknown',
        isUnlocked: access.isUnlocked,
        unlockEndpoint: salonId ? unlockEndpointForSalon(salonId) : null,
        pricePaise: access.isUnlocked ? 0 : pricePaise,
    });

    return { access, lock };
};

// Build the masked/unmasked employee contact payload for a salon viewer.
const buildEmployeeContact = async ({ viewerId, candidate, pricePaise }) => {
    const access = viewerId
        ? await getEmployeeAccess({ viewerId, candidateId: candidate._id })
        : { isUnlocked: false, entitlement: null };

    const lock = await buildContactLock({
        resourceType: EMPLOYEE_PROFILE_CONTACT,
        resourceId: candidate._id,
        isUnlocked: access.isUnlocked,
        unlockEndpoint: unlockEndpointForEmployee(candidate._id),
        pricePaise: access.isUnlocked ? 0 : pricePaise,
    });

    const contact = shapeContact({
        isUnlocked: access.isUnlocked,
        phone: candidate.contact_no || candidate.whatsapp_number,
        email: candidate.email,
        socialLinks: candidate.portfolio_links,
    });

    return { access, lock, contact };
};

export { maskName };

// =======================
// Candidate side controller
// =======================
export const getJobRequestsForCandidate = async (req, res) => {
    try {
        const candidateId = req.user._id; // Candidate logged in
        console.log("candidateId", candidateId);
        
        const user = await Candidate.findOne({ user_id: candidateId })
        
        const c_id = user._id


        const jobRequests = await SuggestedCandidate.find({ candidate_id: c_id })
            .populate({
                path: "job_id",
                select: "job_title job_type salary_range address is_active createdAt",
                populate: {
                    path: "salon_id",
                    select: "salon_name brand_name address contact_number whatsapp_number email instagram_link facebook_link youtube_link"
                }
            })
            .sort({ createdAt: -1 });

        console.log("jobRequests", jobRequests);
        if (!jobRequests) {
            return res.status(404).json({
                success: false,
                message: "No job requests found"
            });
        }

        // Contact details stay masked until the employee unlocks the salon
        // profile. Acceptance does NOT reveal them for free.
        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        const processedData = await Promise.all(
            jobRequests.map(async (request) => {
                const data = request.toObject();
                const salon = data.job_id?.salon_id;
                const salonId = salon?._id || salon || null;
                const { access, lock } = await buildSalonViewerContact({
                    viewerId: req.user._id,
                    salonId,
                    pricePaise,
                });

                if (salon && typeof salon === 'object') {
                    const contact = shapeContact({
                        isUnlocked: access.isUnlocked,
                        phone: salon.contact_number || salon.whatsapp_number,
                        email: salon.email,
                        socialLinks: salonSocialLinks(salon),
                    });
                    data.job_id = {
                        ...(data.job_id || {}),
                        salon_id: {
                            ...salon,
                            ...salonRawSocialFields(salon, access.isUnlocked),
                            salon_name: access.isUnlocked
                                ? (salon.salon_name || '')
                                : maskName(salon.salon_name || ''),
                            contact_number: contact.phone,
                            whatsapp_number: access.isUnlocked
                                ? (salon.whatsapp_number || '')
                                : maskPhone(salon.whatsapp_number || ''),
                            email: contact.email,
                            social_links: contact.social_links,
                        },
                        contact_lock: lock,
                    };
                }

                return data;
            })
        );

        console.log("processedData", processedData)
        return res.status(200).json({
            success: true,
            message: "Job requests fetched successfully",
            total: processedData.length,
            data: processedData
        });
    } catch (error) {
        console.error("Error fetching job requests for candidate:", error);
        return res.status(500).json({
            success: false,
            message: "Error fetching job requests",
            error: error.message
        });
    }
};


export const getRequestedCandidatesForSalon = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({
                success: false,
                message: "Salon not found"
            });
        }

        const requests = await SuggestedCandidate.find()
            .populate({
                path: "job_id",
                match: { salon_id: salon._id },
                select: "job_title job_type salary_range address createdAt"
            })
            .populate({
                path: "candidate_id",
                select: "name gender skills experience contact_no address portfolio_links"
            })
            .sort({ createdAt: -1 });

        // keep only requests that belong to this salon
        const filteredRequests = requests.filter(r => r.job_id);

        if (filteredRequests.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No candidates requested yet"
            });
        }

        // Contact details stay masked until the salon unlocks the employee
        // profile. Acceptance does NOT reveal them for free.
        const pricePaise = await resolvePrice({ resourceType: EMPLOYEE_PROFILE_CONTACT });

        const processedData = await Promise.all(
            filteredRequests.map(async (request) => {
                const data = request.toObject();
                const candidate = data.candidate_id;

                if (!candidate || typeof candidate !== 'object') {
                    data.candidate_id = {
                        name: '',
                        whatsapp_number: '',
                        contact_no: '',
                        email: '',
                        social_links: [],
                        is_unlocked: false,
                    };
                    return data;
                }

                const { access, lock, contact } = await buildEmployeeContact({
                    viewerId: req.user._id,
                    candidate,
                    pricePaise,
                });

                data.candidate_id = {
                    ...candidate,
                    name: access.isUnlocked ? (candidate.name || '') : maskName(candidate.name),
                    contact_no: contact.phone,
                    whatsapp_number: contact.phone,
                    email: contact.email,
                    social_links: contact.social_links,
                    portfolio_links: contact.social_links,
                    is_unlocked: access.isUnlocked,
                    ...lock,
                };

                return data;
            })
        );

        return res.status(200).json({
            success: true,
            message: "Requested candidates fetched successfully",
            total: processedData.length,
            data: processedData
        });
    } catch (error) {
        console.error("Error fetching requested candidates for salon:", error);
        return res.status(500).json({
            success: false,
            message: "Error fetching requested candidates",
            error: error.message
        });
    }
};







// =======================
// Unlock endpoints (profile contact paywall)
// =======================
export const unlockCandidateContact = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id }).select('_id').lean();
        if (!salon) {
            return res.status(403).json({ success: false, message: 'Salon account required to unlock employee profiles' });
        }

        const { candidateId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(candidateId)) {
            return res.status(404).json({ success: false, message: 'Employee profile not found' });
        }
        if (!(await employeeProfileExists(candidateId))) {
            return res.status(404).json({ success: false, message: 'Employee profile not found' });
        }

        const existing = await getEmployeeAccess({ viewerId: req.user._id, candidateId });
        if (existing.isUnlocked) {
            return res.status(409).json({
                success: false,
                error: { code: 409, message: 'Employee profile already unlocked' },
            });
        }

        const pricePaise = await resolvePrice({ resourceType: EMPLOYEE_PROFILE_CONTACT, resourceId: candidateId });
        const result = await unlockEmployeeProfile({
            viewerId: req.user._id,
            candidateId,
            meta: { salonId: String(salon._id), source: 'jobpost_candidate_unlock' },
        });

        return res.json({
            success: true,
            data: {
                ...result,
                is_unlocked: true,
                entitlement_id: result.entitlement?._id || null,
                wallet_txn_id: result.entitlement?.wallet_txn_id || result.transaction?.txnId || null,
                wallet_balance_paise: result.wallet?.balance ?? null,
                unlock_price_paise: pricePaise,
            },
        });
    } catch (error) {
        const code = error?.code || error?.statusCode || 500;
        return res.status(code).json({
            success: false,
            error: { code, message: code >= 500 ? 'Internal Server Error' : error.message },
        });
    }
};

export const unlockJobSalonContact = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }
        const job = await JobPosting.findById(req.params.id).select('salon_id').lean();
        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }

        const salonId = job.salon_id?._id || job.salon_id;
        if (!salonId || !(await salonProfileExists(salonId))) {
            return res.status(404).json({ success: false, message: 'Salon not found for this job' });
        }

        const existing = await getSalonAccess({ viewerId: req.user._id, salonId });
        if (existing.isUnlocked) {
            return res.status(409).json({
                success: false,
                error: { code: 409, message: 'Salon contact already unlocked' },
            });
        }

        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT, resourceId: salonId });
        const result = await unlockSalonProfile({
            viewerId: req.user._id,
            salonId,
            meta: { jobId: String(job._id), source: 'jobpost_salon_unlock' },
        });

        return res.json({
            success: true,
            data: {
                ...result,
                is_unlocked: true,
                entitlement_id: result.entitlement?._id || null,
                wallet_txn_id: result.entitlement?.wallet_txn_id || result.transaction?.txnId || null,
                wallet_balance_paise: result.wallet?.balance ?? null,
                unlock_price_paise: pricePaise,
            },
        });
    } catch (error) {
        const code = error?.code || error?.statusCode || 500;
        return res.status(code).json({
            success: false,
            error: { code, message: code >= 500 ? 'Internal Server Error' : error.message },
        });
    }
};


const sendNOtification = async (candidateId, jobId, title, message) => {
    try {
        // Assuming you have a function to send notifications via Firebase
        const candidate = await User.findById({ _id: candidateId });
        if (!candidate) {
            throw new Error('Candidate not found');

        }
        // Here you would implement the logic to send a notification to the candidate
        const notification = {
            title: title,
            body: message,
            data: {
                jobId: jobId,
                candidateId: candidateId
            }
        };
        // Example of sending a notification using Firebase Admin SDK
        await admin.messaging().sendToDevice(candidate.devicetoken, {
            notification: notification
        });
        // Log or handle the notification sending result
        // For example, you can log the success or failure of the notification
        // This is just a placeholder, implement your actual notification logic
        console.log(`Notification sent to ${candidate.name}: ${message}`);
        console.log(`Notification sent to Candidate ID: ${candidateId} for Job ID: ${jobId} - Message: ${message}`);
    } catch (error) {
        console.error('Error sending notification:', error);
    }
}      