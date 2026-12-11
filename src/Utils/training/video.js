// Utility helpers: video.
import crypto from 'crypto';
import { AppError } from './http.js';

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const BUNNY_ID = /^[A-Za-z0-9-]{10,64}$/;

const env = (...names) => names.map((name) => process.env[name]).find((value) => value);

export const bunnyLibraryId = () => env('BUNNY_LIBRARY_ID', 'BUNNY_STREAM_LIBRARY_ID');
export const bunnyTokenKey = () => env('BUNNY_TOKEN_KEY', 'BUNNY_STREAM_TOKEN_KEY');
export const bunnyApiKey = () => env('BUNNY_API_KEY', 'BUNNY_STREAM_API_KEY');
export const bunnyCdnHost = () => env('BUNNY_CDN_HOSTNAME', 'BUNNY_STREAM_CDN_HOSTNAME');

// Accepts an 11 character id or any normal YouTube link.
export const youtubeId = (input = '') => {
    const value = String(input).trim();
    if (YT_ID.test(value)) return value;
    const match = value.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([A-Za-z0-9_-]{11})/);
    return match ? match[1] : null;
};

// Accepts a raw Bunny Stream guid or any normal embed/play link.
//   https://iframe.mediadelivery.net/embed/<libraryId>/<guid>?token=...
//   https://player.mediadelivery.net/embed/<libraryId>/<guid>
//   https://video.bunnycdn.com/play/<libraryId>/<guid>
export const bunnyVideoId = (input = '') => {
    const value = String(input).trim();
    if (!value) return null;
    if (!value.includes('/') && BUNNY_ID.test(value)) return value;

    let url;
    try { url = new URL(value); } catch { return null; }
    if (!/^https?:$/.test(url.protocol)) return null;

    // Only Bunny hosts. This stops a YouTube link from being treated as a guid
    // just because its last path segment looks like one.
    const host = url.hostname.toLowerCase();
    if (!/(^|\.)(mediadelivery\.net|bunnycdn\.com|bunny\.net)$/.test(host)) return null;

    const segments = url.pathname.split('/').filter(Boolean);
    const marker = segments.findIndex((part) => ['embed', 'play'].includes(part));
    // The guid is the segment after the library id.
    const candidate = marker >= 0 ? segments[marker + 2] : segments[segments.length - 1];
    return candidate && BUNNY_ID.test(candidate) ? candidate : null;
};

// Validate video input.
export const parseVideo = (video = {}) => {
    if (video.provider === 'youtube') {
        const id = youtubeId(video.videoId);
        if (!id) throw new AppError(400, 'Invalid YouTube link or id');
        return { provider: 'youtube', videoId: id };
    }
    if (video.provider === 'bunny') {
        const id = bunnyVideoId(video.videoId);
        if (!id) throw new AppError(400, 'Paste a Bunny video id or embed link');
        return { provider: 'bunny', videoId: id };
    }
    throw new AppError(400, 'video must be { provider: "youtube" | "bunny", videoId }');
};

// Allow only https links of known meeting apps. Empty value removes the link.
export const parseMeetLink = (link) => {
    if (!link) return null;
    let url;
    try { url = new URL(String(link).trim()); } catch { url = null; }
    const allowed = /^(meet\.google\.com|([a-z0-9-]+\.)?zoom\.us|teams\.microsoft\.com)$/;
    if (url?.protocol !== 'https:' || !allowed.test(url.hostname)) {
        throw new AppError(400, 'meetLink must be a Google Meet, Zoom or Teams https link');
    }
    return url.href;
};

// Built only after the access check has passed.
export const playerFor = ({ provider, videoId }) => {
    if (provider === 'youtube') {
        return { provider, embedUrl: `https://www.youtube.com/embed/${videoId}?rel=0` };
    }

    const library = bunnyLibraryId();
    if (!library) throw new AppError(503, 'Paid video hosting is not configured');

    const key = bunnyTokenKey();
    // No token key: the embed URL still works when token authentication is off
    // for the library. With token auth on, Bunny itself rejects the request.
    if (!key) {
        return { provider, embedUrl: `https://iframe.mediadelivery.net/embed/${library}/${videoId}` };
    }

    const expires = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
    const token = crypto.createHash('sha256').update(`${key}${videoId}${expires}`).digest('hex');
    return {
        provider,
        expiresAt: new Date(expires * 1000),
        embedUrl: `https://iframe.mediadelivery.net/embed/${library}/${videoId}?token=${token}&expires=${expires}`,
    };
};
