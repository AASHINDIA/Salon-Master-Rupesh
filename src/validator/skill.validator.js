import { body, param } from 'express-validator';

export const validateCreateSkill = [
  body('skill_name')
    .notEmpty()
    .withMessage('Skill name is required')
    .isString()
    .withMessage('Skill name must be a string')
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Skill name must be between 1 and 100 characters'),
];

export const validateUpdateSkill = [
  param('id')
    .notEmpty()
    .withMessage('Skill ID is required')
    .isMongoId()
    .withMessage('Invalid skill ID format'),
  body('skill_name')
    .notEmpty()
    .withMessage('Skill name is required')
    .isString()
    .withMessage('Skill name must be a string')
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Skill name must be between 1 and 100 characters'),
];

export const validateSkillId = [
  param('id')
    .notEmpty()
    .withMessage('Skill ID is required')
    .isMongoId()
    .withMessage('Invalid skill ID format'),
];