// Utility helpers: video.
import crypto from 'crypto';
import { AppError } from './http.js';

const YT_ID = /^[A-Za-z0-9_-]{11}$/;

// Accepts an 11 character id or any normal YouTube link.
export const youtubeId = (input = '') => {
    const value = String(input).trim();
    if (YT_ID.test(value)) return value;
    const match = value.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([A-Za-z0-9_-]{11})/);
    return match ? match[1] : null;
};

// Validate video input.
export const parseVideo = (video = {}) => {
    if (video.provider === 'youtube') {
        const id = youtubeId(video.videoId);
        if (!id) throw new AppError(400, 'Invalid YouTube link or id');
        return { provider: 'youtube', videoId: id };
    }
    if (video.provider === 'bunny' && /^[A-Za-z0-9-]{10,64}$/.test(video.videoId || '')) {
        return { provider: 'bunny', videoId: video.videoId };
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
    const { BUNNY_LIBRARY_ID: library, BUNNY_TOKEN_KEY: key } = process.env;
    if (!library || !key) throw new AppError(503, 'Paid video hosting is not configured');
    const expires = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
    const token = crypto.createHash('sha256').update(`${key}${videoId}${expires}`).digest('hex');
    return {
        provider,
        expiresAt: new Date(expires * 1000),
        embedUrl: `https://player.mediadelivery.net/embed/${library}/${videoId}?token=${token}&expires=${expires}`,
    };
};
