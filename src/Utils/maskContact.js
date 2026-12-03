/**
 * Canonical contact-masking helpers.
 *
 * These are the ONLY masking functions new code should use. They are used by
 * listings, leads, job applications and the paywall so every endpoint masks
 * the same fields in the same way.
 *
 * Rules:
 *  - Phone: keep first 2 and last 2 characters.  9876543210 -> 98******10
 *  - Email: keep first 2 and the domain.          kumar@gmail.com -> ku***@gmail.com
 *  - Name:  keep first/last letter of each word.  Rupesh Kumar -> R****h K***r
 *  - URL:   keep the host, hide the path.         instagram.com/rupesh -> instagram.com/***
 */

const stars = (count) => '*'.repeat(Math.max(count, 1));

export const maskPhone = (phone = '', { visibleStart = 2, visibleEnd = 2 } = {}) => {
  if (phone === undefined || phone === null) return '';
  const str = String(phone).trim();
  if (!str) return '';

  const start = Math.max(0, Math.min(visibleStart, str.length));
  const end = Math.max(0, Math.min(visibleEnd, str.length - start));

  if (str.length <= start + end) return stars(str.length);

  return `${str.slice(0, start)}${stars(str.length - start - end)}${str.slice(str.length - end)}`;
};

export const maskEmail = (email = '') => {
  if (!email || !String(email).includes('@')) return email ? String(email) : '';
  const [local, domain] = String(email).split('@');
  if (!local) return String(email);
  const visible = local.slice(0, 2);
  return `${visible}${stars(local.length - visible.length)}@${domain}`;
};

export const maskName = (name = '') => {
  if (!name) return '';
  return String(name)
    .trim()
    .split(/\s+/)
    .map((word) => {
      if (word.length <= 1) return '*';
      if (word.length === 2) return `${word[0]}*`;
      return `${word[0]}${stars(word.length - 2)}${word[word.length - 1]}`;
    })
    .join(' ');
};

export const maskUrl = (url = '') => {
  if (!url) return '';
  try {
    const parsed = new URL(String(url).startsWith('http') ? String(url) : `https://${url}`);
    return `${parsed.host}/***`;
  } catch {
    return '***';
  }
};

export const maskSocialLinks = (links = []) => {
  if (!Array.isArray(links)) return [];
  return links.map((link) => {
    if (typeof link === 'string') {
      return { platform: 'link', url: maskUrl(link), locked: true };
    }
    return {
      platform: link?.platform || 'link',
      url: maskUrl(link?.url),
      locked: true,
    };
  });
};

/**
 * Mask every sensitive field of a candidate / applicant / lead in one call.
 * Pass `visible: true` to return the original values (after a paid unlock).
 */
export const maskContact = (
  { name, phone, email, socialLinks, portfolioLinks } = {},
  { visible = false } = {}
) => {
  const links = socialLinks ?? portfolioLinks ?? [];

  if (visible) {
    return {
      name: name || '',
      phone: phone || '',
      email: email || '',
      socialLinks: Array.isArray(links) ? links : [],
    };
  }

  return {
    name: maskName(name),
    phone: maskPhone(phone),
    email: maskEmail(email),
    socialLinks: maskSocialLinks(links),
  };
};

export default {
  maskPhone,
  maskEmail,
  maskName,
  maskUrl,
  maskSocialLinks,
  maskContact,
};
