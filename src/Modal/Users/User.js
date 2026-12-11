import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const UserSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
    },
    email: {
        type: String,

    },
    password: {
        type: String,
        required: function () {
            // Imported profiles and OTP-only listing owners are password-less
            // placeholders until the owner sets one (which stays optional).
            return this.auth_provider === 'local' && !this.imported && !this.otp_only;
        },
    },
    imported: {
        type: Boolean,
        default: false,
        index: true,
    },
    // Account created from a classified listing phone number. It signs in with
    // OTP only and never needs a password.
    otp_only: {
        type: Boolean,
        default: false,
        index: true,
    },
    permissions: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Permission"
    }],
    domain_type: {
        type: String,
        enum: [
            'salon',
            'worker',
            'company',
            'admin',
            'superadmin',
            'sales',
            'training',
            'franchise'
        ],
        required: true
    },
    sub_domain_type: {
        type: String,
        enum: ['buyer', 'seller', 'other'],
        default: 'other'
    },
    whatsapp_number: {
        type: String,
        index: true,
    },
    otp_verified: {
        type: Boolean,
        default: false,
    },
    whatsapp_uid: {
        type: String,
        maxlength: 500 // Increased length to handle long UIDs
    },
    otp_code: {
        type: String,
    },
    otp_sent_at: {
        type: Date,
    },
    otp_attempts: {
        type: Number,
        default: 0,
    },
    otp_expires_at: {
        type: Date,
    },
    email_verified_at: {
        type: Date,
    },
    isSuspended: {
        type: Boolean,
        default: false,
        index: true
    },
    access_token: {
        type: String,
    },
    refresh_token: {
        type: String,
    },
    devicetoken: {
        type: String,
    },
    auth_provider: {
        type: String,
        enum: ['local', 'google'],
        default: 'local',
    },
    provider_id: {
        type: String, // Google's `sub` claim
        sparse: true,
        index: true,
    },
}, {
    timestamps: true
});



UserSchema.pre('save', async function (next) {
    if (!this.isModified('password')) return next();
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
});

UserSchema.methods.matchPassword = async function (enteredPassword) {
    return await bcrypt.compare(enteredPassword, this.password);
};

UserSchema.methods.generateTokens = function () {
    const accessToken = jwt.sign(
        { id: this._id, email: this.email, role: this.domain_type },
        process.env.JWT_SECRET,
        
    );

    const refreshToken = jwt.sign(
        { id: this._id, email: this.email, role: this.domain_type },
        process.env.JWT_REFRESH_SECRET,
        { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d' },
    );

    return { accessToken, refreshToken };
};

UserSchema.methods.isOtpValid = function () {
    return this.otp_expires_at && new Date() < this.otp_expires_at;
};

UserSchema.virtual('salons', {
    ref: 'UserRegistration',
    localField: '_id',
    foreignField: 'user_id',
});

UserSchema.virtual('favorites', {
    ref: 'Favorite',
    localField: '_id',
    foreignField: 'user_id',
});


UserSchema.virtual('cartItems', {
    ref: 'CartItem',
    localField: '_id',
    foreignField: 'user_id',
});

UserSchema.set('toObject', { virtuals: true });
UserSchema.set('toJSON', { virtuals: true });

const User = mongoose.model('User', UserSchema);

export default User;



