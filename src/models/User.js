import mongoose, { Schema, model } from 'mongoose';

const UserSchema = new Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  phone: { type: String, required: true, trim: true },
  whatsappOptIn: { type: Boolean, default: false },
  status: { type: String, enum: ['ACTIVE', 'SUSPENDED', 'CLOSED'], default: 'ACTIVE' },
}, { timestamps: true });

export const User = model('User', UserSchema);