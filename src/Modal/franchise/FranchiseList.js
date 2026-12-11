import mongoose from "mongoose";

const FranchiseListSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",         
            index: true,
        },
        // Staff member (admin/superadmin/sales) who created the listing on
        // behalf of the business owner.
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            index: true,
        },
        // Canonical phone used to resolve the owner account across formatting
        // variants (98765..., 098765..., +9198765...).
        phoneNormalized: {
            type: String,
            index: true,
            trim: true,
        },
        // An owner account is unverified until the phone holder logs in with
        // OTP. Unverified listings stay public but keep contact details masked.
        verificationStatus: {
            type: String,
            enum: ["unverified", "verified"],
            default: "unverified",
            index: true,
        },
        verifiedAt: {
            type: Date,
        },
        fullName: {
            type: String,
            required: true,
            trim: true,
        },
        idDetails: {
            type: String,
        
        },
        phoneNumber: {
            type: String,
            required: true,
            trim: true,

        },
        email: {
            type: String,
            required: true,
            lowercase: true,
            trim: true,

        },
        shopName: {
            type: String,
            required: true,
            trim: true,
        },
        heading: {
            type: String,
            required: true,
            trim: true,
        },
        status: {
            type: String,
            enum: ["active", "inactive"],
            required: true,
            default: "active",
            trim: true,
        },
        description: {
            type: String,
            maxlength: 1000,
            trim: true,
        },
        short_description: {
            type: String,
            maxlength: 200,
            trim: true,
        },
        advertisementDetails: {
            type: String,
            maxlength: 200,
            trim: true,
        },
        address: {
            type: String,
            maxlength: 200,
            trim: true,
        },
        country: {
            type: String,
            trim: true,
            maxlength: 100,
        },
        contactVisibility: {
            type: String,
            enum: ["public", "masked"],
            default: "public",
            trim: true,
        },
        advertisementImages: {
            type: [String],
            validate: [
                (arr) => arr.length <= 5,
                "You can upload a maximum of 5 images",
            ],
        },
        expiredAt: {
            type: Date,
            default: () => new Date(Date.now() + 60 * 24 * 60 * 60 * 1000), // 60 days
        },
        termsAccepted: {
            type: Boolean,
            required: true,
            default: false,
        },
    },
    { timestamps: true }
);

export default mongoose.model("FranchiseList", FranchiseListSchema);
