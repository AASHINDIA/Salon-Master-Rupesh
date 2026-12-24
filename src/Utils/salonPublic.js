/**
 * Public salon display rules:
 *  - Everyone can see the salon name and phone/WhatsApp numbers.
 *  - Email and social links are private and only returned when the salon is
 *    viewing its own profile (showPrivate = true) or the response should not
 *    expose them at all.
 */
import { maskName, maskPhone } from './maskContact.js';

export const PRIVATE_SALON_FIELDS = [
  'email',
  'instagram_link',
  'facebook_link',
  'youtube_link',
  'social_links',
];

export const salonSocialLinks = (salon = {}) =>
  [
    salon.instagram_link && { platform: 'instagram', url: salon.instagram_link },
    salon.facebook_link && { platform: 'facebook', url: salon.facebook_link },
    salon.youtube_link && { platform: 'youtube', url: salon.youtube_link },
  ].filter(Boolean);

export const shapeSalonForViewer = (
  salon,
  { showPrivate = false, maskContact = false, maskSalonName = false } = {}
) => {
  if (!salon || typeof salon !== 'object') return salon;

  const doc = typeof salon.toObject === 'function' ? salon.toObject() : { ...salon };

  if (doc.salon_name !== undefined) {
    doc.salon_name = maskSalonName
      ? (doc.salon_name ? maskName(doc.salon_name) : '')
      : (doc.salon_name || '');
  }

  const rawContact = doc.contact_number || doc.whatsapp_number || '';
  const rawWhatsapp = doc.whatsapp_number || '';
  doc.contact_number = maskContact
    ? (rawContact ? maskPhone(rawContact) : '')
    : rawContact;
  doc.whatsapp_number = maskContact
    ? (rawWhatsapp ? maskPhone(rawWhatsapp) : '')
    : rawWhatsapp;

  if (showPrivate) {
    doc.email = doc.email || '';
    doc.instagram_link = doc.instagram_link || '';
    doc.facebook_link = doc.facebook_link || '';
    doc.youtube_link = doc.youtube_link || '';
    doc.social_links = salonSocialLinks(doc);
  } else {
    for (const field of PRIVATE_SALON_FIELDS) {
      delete doc[field];
    }
  }

  return doc;
};

export const isSalonOwner = (salon = {}, viewerId = null) => {
  if (!viewerId || !salon) return false;
  const viewer = String(viewerId);
  const ownerId = salon.owner_id?._id || salon.owner_id || salon.ownerId;
  const userId = salon.user_id?._id || salon.user_id;
  return Boolean(
    (ownerId && String(ownerId) === viewer) ||
    (userId && String(userId) === viewer)
  );
};

export default {
  PRIVATE_SALON_FIELDS,
  salonSocialLinks,
  shapeSalonForViewer,
  isSalonOwner,
};
