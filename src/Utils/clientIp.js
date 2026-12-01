/**
 * Build a stable rate-limit key from a request's client IP.
 *
 * IPv4 addresses are used as-is. IPv6 addresses are grouped by their /64
 * subnet, because a single IPv6 client typically controls that whole range
 * and can otherwise rotate addresses to bypass limits.
 */
const ipv6Groups = (address) => {
  const [head, tail] = address.split('::');
  const headGroups = head ? head.split(':') : [];
  if (tail === undefined) return headGroups;
  const tailGroups = tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  return [...headGroups, ...Array(Math.max(missing, 0)).fill('0'), ...tailGroups];
};

export const clientIpKey = (req) => {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';

  // IPv4, including IPv4-mapped IPv6 such as ::ffff:127.0.0.1
  if (!ip.includes(':')) return ip;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (!mapped.includes(':')) return mapped;
  }

  const groups = ipv6Groups(ip.split('%')[0].toLowerCase());
  return `${groups.slice(0, 4).join(':')}::/64`;
};

export default clientIpKey;
