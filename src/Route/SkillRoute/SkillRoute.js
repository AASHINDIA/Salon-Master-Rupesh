import { addSkill, getAllSkills, updateSkill, deleteSkill } from "../../Controller/SkillController/Skill.js";
import { validateCreateSkill, validateUpdateSkill, validateSkillId } from '../../validator/skill.validator.js';

import express from "express";
import { protect } from '../../Middlewares/authMiddleware/auth.js';
const router = express.Router();

// Get all skills (public)
router.get('/', getAllSkills);

// Protected routes (require authentication)
router.use(protect);

// Add a new skill
router.post('/addSkill', validateCreateSkill, addSkill);

// Update an existing skill
router.put('/:id', validateUpdateSkill, updateSkill);

// Delete a skill
router.delete('/:id', validateSkillId, deleteSkill);

export default router;