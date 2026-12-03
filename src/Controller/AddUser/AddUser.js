import User from "../../Modal/Users/User.js";
import Company from "../../Modal/Compony/ComponyModal.js";
import Salon from "../../Modal/Salon/Salon.js";
import mongoose from "mongoose";
import Candidate from "../../Modal/Candidate/Candidate.js";
import { ensureOwnerMember } from "../../services/ownershipService.js";
import { provisionUserWallet } from "../../services/walletProvisioning.js";
export const addUser = async (req, res) => {
    try {
        const { name, email, password, whatsapp_number, domain_type } = req.body;

        // Check if user already exists (by email OR WhatsApp number)
        const existingUser = await User.findOne({
            $or: [{ email }, { whatsapp_number }]
        });

        if (existingUser) {
            return res.status(400).json({ message: 'User already exists with this email or WhatsApp number' });
        }

        // Create new user
        const newUser = new User({
            name,
            email,
            password,
            whatsapp_number,
            domain_type
        });

        await newUser.save();

        if (domain_type === 'company') {
            const newCompany = new Company({
                user_id: newUser._id,
                whatsapp_number:newUser.whatsapp_number,

                
            });
            await newCompany.save();
        } else if (domain_type === 'salon') {
            const newSalon = new Salon({
                user_id: newUser._id,
                owner_id: newUser._id,
                whatsapp_number: newUser.whatsapp_number,
                is_claimed: true,
                claimed_at: new Date(),
                claim_status: 'VERIFIED',
                listing_status: 'PUBLISHED',
                source_type: 'OWNER_PROVIDED',
                phone_source: 'OWNER',
            });
            await newSalon.save();
            await ensureOwnerMember(newSalon);
        } else if (domain_type === 'worker') {
            const newCandidate = new Candidate({
                user_id: newUser._id,
                contact_no:newUser.whatsapp_number,
            });

            await newCandidate.save();
        }
        // Provision a wallet for admin-created accounts too (same ₹50 default).
        let walletSummary = null;
        try {
            const provisioned = await provisionUserWallet({
                userId: newUser._id,
                name: newUser.name,
                email: newUser.email,
                phone: newUser.whatsapp_number,
                applySignupBonus: true,
            });
            walletSummary = {
                walletId: provisioned.wallet._id,
                balance: provisioned.wallet.balance,
                heldBalance: provisioned.wallet.heldBalance,
                currency: provisioned.wallet.currency,
                signupBonusPaise: provisioned.bonusPaise,
            };
        } catch (walletError) {
            console.error('Wallet provisioning failed while creating user:', walletError);
        }

            res.status(201).json({
                message: 'User created successfully',
                user: newUser,
                wallet: walletSummary,
            });
        } catch (error) {
            console.error('Error adding user:', error);
            res.status(500).json({ message: 'Server error' });
        }
    };
