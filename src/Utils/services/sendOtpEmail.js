// services/sendOtpEmail.js
import { generateOTP } from '../generateOtp.js';
import { emailTransporter } from '../emailTransporter.js';
import { otpEmailTemplate,companyCartEmailTemplate,superAdminCartEmailTemplate } from '../emailTemplates.js';


export const sendOtpEmail = async (user, options = {}) => {
    try {
        const otp = generateOTP(options.length || 6, options.type || 'numeric');
        user.otp_code = otp;
        user.otp_sent_at = new Date();
        await user.save();

        const { subject, text, html } = otpEmailTemplate(otp, user.name);

        const mailOptions = {
            from: `"${process.env.FROM_NAME}" <${process.env.EMAIL_USER}>`,
            to: user.email,
            subject,
            text,
            html,
        };

        await emailTransporter.sendMail(mailOptions);

        return { success: true, message: 'OTP sent successfully' };
    } catch (error) {
        console.error('Failed to send OTP email:', error);
        return { success: false, message: 'Failed to send OTP email', error };
    }
};







export const sendCartAddedEmails = async (user, product, company, companyEmail, superAdminEmail) => {
    if (!user || !product) {
        return { success: false, message: 'Missing user or product details for cart notification' };
    }

    const from = `"${process.env.FROM_NAME}" <${process.env.EMAIL_USER}>`;
    const results = [];

    try {
        /** 1️⃣ Email to Company (only if an email exists) */
        if (companyEmail && String(companyEmail).trim()) {
            const { subject: companySubject, text: companyText, html: companyHtml } =
                companyCartEmailTemplate(user, product);

            await emailTransporter.sendMail({
                from,
                to: String(companyEmail).trim(),
                subject: companySubject,
                text: companyText,
                html: companyHtml,
            });
            results.push('company');
        }

        /** 2️⃣ Email to Super Admin (only if configured) */
        if (superAdminEmail && String(superAdminEmail).trim() && company) {
            const { subject: adminSubject, text: adminText, html: adminHtml } =
                superAdminCartEmailTemplate(user, product, company);

            await emailTransporter.sendMail({
                from,
                to: String(superAdminEmail).trim(),
                subject: adminSubject,
                text: adminText,
                html: adminHtml,
            });
            results.push('super_admin');
        }

        return {
            success: true,
            sentTo: results,
            message: results.length
                ? 'Cart notification emails sent successfully'
                : 'No notification email configured; skipped',
        };
    } catch (error) {
        console.error('Failed to send cart notification emails:', error);
        return { success: false, message: 'Failed to send cart notification emails', error };
    }
};

