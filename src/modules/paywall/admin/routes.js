import express from 'express';
import { PaywallProduct, Entitlement } from '../../../models/index.js';
import { AppError } from '../../../core/errorHandler.js';
import { authenticate, authorizeRole } from '../../../core/auth.js';

const router = express.Router();

// All admin routes require a valid admin/superadmin token.
router.use(authenticate, authorizeRole(['ADMIN']));
router.get('/products', async (req, res) => {
  try {
    const { search, is_active } = req.query;
    let filter = {};

    if (search) {
      filter.code = { $regex: search, $options: 'i' };
    }
    if (is_active !== undefined) {
      filter.is_active = is_active === 'true';
    }

    const products = await PaywallProduct.find(filter).lean();
    return res.json({ success: true, data: products });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
});

router.get('/products/:code', async (req, res) => {
  try {
    const product = await PaywallProduct.findOne({ code: req.params.code, is_active: true }).lean();
    if (!product) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Product not found' } });
    }
    return res.json({ success: true, data: product });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
});

router.post('/products', async (req, res) => {
  try {
    const { code, name, description, price_paise, currency, is_active } = req.body;
    if (!code || !name || price_paise === undefined) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Missing required fields' } });
    }

    const existing = await PaywallProduct.findOne({ code });
    if (existing) {
      return res.status(409).json({ success: false, error: { code: 409, message: 'Product code already exists' } });
    }

    const product = new PaywallProduct({
      code,
      name,
      description,
      price_paise,
      currency,
      is_active: is_active ?? true,
    });

    await product.save();
    return res.status(201).json({ success: true, data: product });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
});

router.put('/products/:code', async (req, res) => {
  try {
    const { code } = req.params;
    const update = req.body;
    const product = await PaywallProduct.findOneAndUpdate(
      { code },
      { $set: update },
      { new: true }
    ).lean();

    if (!product) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Product not found' } });
    }

    return res.json({ success: true, data: product });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
});

router.delete('/products/:code', async (req, res) => {
  try {
    const { code } = req.params;
    const product = await PaywallProduct.findOneAndDelete({ code });
    if (!product) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Product not found' } });
    }
    return res.json({ success: true, message: 'Product deleted' });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
});

router.get('/revenue', async (req, res) => {
  try {
    const { resourceType } = req.query;
    const match = {};
    if (resourceType) match.resource_type = resourceType;

    const total = await Entitlement.aggregate([
      { $match: match },
      { $group: { _id: '$owner_id', total_paise: { $sum: '$price_paise' } } },
      { $project: { owner_id: 1, total_paise: 1, _id: 0 } }
    ]);

    const revenue = total.reduce((acc, item) => {
      const rupees = Math.round(item.total_paise / 100);
      acc[item.owner_id] = rupees;
      return acc;
    }, {});

    return res.json({ success: true, data: revenue });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
});

export default router;