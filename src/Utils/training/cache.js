// Optional Redis cache. Without REDIS_URL everything still works, just uncached.
let redisPromise;
// Connect to Redis once.
const client = () => {
    if (!process.env.REDIS_URL) return null;
    redisPromise ??= import('ioredis').then(({ default: Redis }) => {
        const r = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
        r.on('error', (e) => console.error('Redis:', e.message));
        return r;
    });
    return redisPromise;
};

export const cached = async (key, load, ttl = 60) => {
    let r, fullKey;
    try {
        r = await client();
        if (r) {
            const version = (await r.get('training:v')) || '0';
            fullKey = `training:${version}:${key}`;
            const hit = await r.get(fullKey);
            if (hit) return JSON.parse(hit);
        }
    } catch { r = null; } // Redis down: read from MongoDB
    const value = JSON.parse(JSON.stringify(await load()));
    if (r) r.set(fullKey, JSON.stringify(value), 'EX', ttl).catch(() => {});
    return value;
};

// Call after any admin write: old keys are ignored and expire on their own.
export const bustCache = async () => {
    try { await (await client())?.incr('training:v'); } catch { /* expires by TTL */ }
};
