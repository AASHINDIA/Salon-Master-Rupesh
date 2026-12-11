// Bunny Stream helpers: create a video, upload the file and read its status.
//
// Bunny API reference: https://docs.bunny.net/reference/video_createvideo
// Uploads are a direct binary PUT; encoding then happens asynchronously.
import fs from 'fs';
import { AppError } from './http.js';
import { bunnyApiKey, bunnyCdnHost, bunnyLibraryId } from './video.js';

export const isBunnyConfigured = () => Boolean(bunnyLibraryId() && bunnyApiKey());

const base = () => `https://video.bunnycdn.com/library/${bunnyLibraryId()}`;

const parse = (text) => {
    if (!text) return null;
    try { return JSON.parse(text); } catch { return { message: text }; }
};

const header = () => ({
    AccessKey: bunnyApiKey(),
    accept: 'application/json',
});

const call = async (path, init = {}) => {
    if (!isBunnyConfigured()) {
        throw new AppError(503, 'Bunny video hosting is not configured', 'BUNNY_NOT_CONFIGURED');
    }
    const res = await fetch(`${base()}${path}`, {
        ...init,
        headers: { ...header(), ...(init.headers || {}) },
        signal: AbortSignal.timeout(30_000),
    });
    const data = parse(await res.text());
    if (!res.ok) {
        throw new AppError(502, data?.message || `Bunny API failed (${res.status})`, 'BUNNY_API_ERROR');
    }
    return data;
};

export const createBunnyVideo = (title) => call('/videos', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: String(title || 'Lesson video').slice(0, 150) }),
});

export const getBunnyVideo = (guid) => call(`/videos/${encodeURIComponent(guid)}`);

export const deleteBunnyVideo = (guid) => call(`/videos/${encodeURIComponent(guid)}`, {
    method: 'DELETE',
});

// Direct upload. `filePath` is a temp file written by multer.
export const uploadBunnyFile = async (guid, filePath) => {
    if (!isBunnyConfigured()) {
        throw new AppError(503, 'Bunny video hosting is not configured', 'BUNNY_NOT_CONFIGURED');
    }
    const { size } = await fs.promises.stat(filePath);
    const res = await fetch(`${base()}/videos/${encodeURIComponent(guid)}`, {
        method: 'PUT',
        headers: {
            ...header(),
            'content-type': 'application/octet-stream',
            'content-length': String(size),
        },
        body: fs.createReadStream(filePath),
        duplex: 'half',
        signal: AbortSignal.timeout(20 * 60_000),
    });
    const data = parse(await res.text());
    if (!res.ok) {
        throw new AppError(502, data?.message || `Bunny upload failed (${res.status})`, 'BUNNY_UPLOAD_FAILED');
    }
    return data;
};

// Bunny status: 0 created, 1 uploaded, 2 processing, 3 transcoding,
// 4 finished, 5 error. Poll briefly; the lesson can still be saved while a
// long video keeps encoding.
export const waitForBunnyVideo = async (guid, { timeoutMs = 25_000, intervalMs = 3_000 } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let video = await getBunnyVideo(guid);
    while (Number(video?.status) < 4 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        video = await getBunnyVideo(guid);
    }
    return video;
};

export const bunnyThumbnail = (guid, video) => {
    const host = bunnyCdnHost();
    if (!host || !video?.thumbnailFileName) return null;
    return `https://${host}/${guid}/${video.thumbnailFileName}`;
};
