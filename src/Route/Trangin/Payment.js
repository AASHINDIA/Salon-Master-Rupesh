import express from "express";
import { protect } from "../../Middlewares/authMiddleware/auth.js";
import { createTrainingOrder, verifyTrainingPayment, walletTrainingPayment } from "../../Controller/Tranginvideo/payment.js";
const router = express.Router();

router.post("/payments", protect, createTrainingOrder);
router.post("/payments/verify", protect, verifyTrainingPayment);
router.post("/payments/wallet", protect, walletTrainingPayment);

export default router;