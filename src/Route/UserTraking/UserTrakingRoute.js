import express from "express";
import { getAllUsers, getUserProfileById } from "../../Controller/userTrakingSystem/userTraking.js";
import { optionalAuth } from "../../Middlewares/authMiddleware/auth.js";
const router = express.Router();

// Get profile of a particular user
router.get("/:userId/profile", optionalAuth, getUserProfileById);
router.get("/getAllUsers", optionalAuth, getAllUsers);

export default router;
