import User from '../../Modal/Users/User.js'
import Candidate from '../../Modal/Candidate/Candidate.js'
import Compony from '../../Modal/Compony/ComponyModal.js'
import Salon from '../../Modal/Salon/Salon.js'
import CommonSeller from '../../Modal/sales/commonseller.js'
import traininginstitute from '../../Modal/traininginstitute/training_institute.js'
import franchise from '../../Modal/franchise/franchise.js'
import { maskName, maskPhone, maskEmail, maskSocialLinks } from '../../Utils/maskContact.js';

export const getAllUsers = async (req, res) => {
  try {
    // pagination params
    const { page = 1, limit = 10, search = "" } = req.query;

    // search filter
    const searchFilter = search
      ? {
        $or: [
          { name: { $regex: search, $options: "i" } }, // case-insensitive
          { whatsapp_number: { $regex: search, $options: "i" } },
        ],
      }
      : {};

    // fetch users with pagination
    const users = await User.find(searchFilter)
      .select(
        "-password -access_token -refresh_token -devicetoken -otp_sent_at -otp_attempts -otp_expires_at"
      ) // exclude sensitive fields
      .skip((page - 1) * limit)
      .limit(Number(limit))
      .sort({ createdAt: -1 });

    // total users count
    const totalUsers = await User.countDocuments(searchFilter);

    res.status(200).json({
      success: true,
      page: Number(page),
      limit: Number(limit),
      totalUsers,
      totalPages: Math.ceil(totalUsers / limit),
      data: users,
    });
  } catch (error) {
    console.error("Error fetching users:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch users",
      error: error.message,
    });
  }
};




export const getUserProfileById = async (req, res) => {
  try {
    const { userId } = req.params;

    // get base user (hide sensitive fields)
    const user = await User.findById(userId).select(
      "-password -access_token -refresh_token -devicetoken -otp_sent_at -otp_attempts -otp_expires_at"
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    let profile = null;

    if (user.domain_type === "worker") {
      profile = await Candidate.findOne({ user_id: user._id });
    } else if (user.domain_type === "company") {
      profile = await Compony.findOne({ user_id: user._id });
    } else if (user.domain_type === "salon") {
      profile = await Salon.findOne({ user_id: user._id });
    }
    else if (user.domain_type === "sales") {
      profile = await CommonSeller.findOne({ userId: user._id });
    }
    else if (user.domain_type === "training") {
      profile = await traininginstitute.findOne({ userId: user._id });
    }

    else if (user.domain_type === "franchise") {
      profile = await franchise.findOne({ userId: user._id });
    }

    // Public tracking profile: mask contact details unless the viewer is the
    // account owner or an admin. This endpoint previously leaked full profiles.
    const viewer = req.user || null;
    const isOwner = Boolean(viewer && String(viewer._id) === String(user._id));
    const isAdmin = Boolean(viewer && ["admin", "superadmin"].includes(viewer.domain_type));

    if (profile && !isOwner && !isAdmin) {
      const doc = typeof profile.toObject === "function" ? profile.toObject() : { ...profile };

      if (user.domain_type === "worker") {
        doc.name = maskName(doc.name || "");
        doc.contact_no = maskPhone(doc.contact_no || "");
        doc.email = maskEmail(doc.email || "");
        doc.portfolio_links = maskSocialLinks(
          Array.isArray(doc.portfolio_links) ? doc.portfolio_links : []
        );
      } else if (user.domain_type === "salon") {
        doc.salon_name = maskName(doc.salon_name || "");
        doc.contact_number = maskPhone(doc.contact_number || "");
        doc.whatsapp_number = maskPhone(doc.whatsapp_number || "");
        doc.email = maskEmail(doc.email || "");
        doc.social_links = maskSocialLinks(
          [
            doc.instagram_link && { platform: "instagram", url: doc.instagram_link },
            doc.facebook_link && { platform: "facebook", url: doc.facebook_link },
            doc.youtube_link && { platform: "youtube", url: doc.youtube_link },
          ].filter(Boolean)
        );
      }

      profile = doc;
    }

    let userResponse = typeof user.toObject === "function" ? user.toObject() : user;
    if (!isOwner && !isAdmin) {
      userResponse.email = maskEmail(userResponse.email || "");
      userResponse.whatsapp_number = maskPhone(userResponse.whatsapp_number || "");
    }

    res.status(200).json({
      success: true,
      user: userResponse,
      profile,
    });
  } catch (error) {
    console.error("Error fetching user profile:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch user profile",
      error: error.message,
    });
  }
};