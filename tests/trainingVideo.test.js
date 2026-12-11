import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import MainUser from '../src/Modal/Users/User.js';
import Course from '../src/Modal/Training/Course.js';
import Lesson from '../src/Modal/Training/Lesson.js';
import { bunnyVideoId, parseVideo, playerFor } from '../src/Utils/training/video.js';
import { config } from '../src/Config/index.js';

let app;
let admin;
let token;
let paidCourse;
let freeCourse;

const GUID = '0f4e1f5a-1d3c-4c8e-9f2a-123456789abc';

const makeCourse = (overrides = {}) => Course.create({
  category: 'masterclass',
  format: 'series',
  title: `Video course ${uuidv4()}`,
  description: 'Video rules test',
  price: 499,
  status: 'published',
  publishAt: new Date(Date.now() - 60_000),
  ...overrides,
});

describe('Training video hosting', () => {
  beforeAll(async () => {
    const { default: appModule } = await import('../src/app.js');
    app = appModule;

    admin = await MainUser.create({
      name: 'Video Admin',
      email: `video-admin-${uuidv4()}@example.com`,
      whatsapp_number: '+919876500333',
      whatsappOptIn: true,
      domain_type: 'superadmin',
      imported: true,
    });
    token = jwt.sign({ id: admin._id.toString(), role: 'superadmin' }, config.jwt.secret, {
      expiresIn: '1h',
    });

    paidCourse = await makeCourse();
    freeCourse = await makeCourse({ category: 'free', price: 0, provider: null });
  }, 60000);

  afterAll(async () => {
    if (paidCourse?._id || freeCourse?._id) {
      const ids = [paidCourse?._id, freeCourse?._id].filter(Boolean);
      await Lesson.deleteMany({ course: { $in: ids } });
      await Course.deleteMany({ _id: { $in: ids } });
    }
    if (admin?._id) await MainUser.deleteOne({ _id: admin._id });
  }, 60000);

  test('accepts a Bunny guid or embed/play link', () => {
    expect(bunnyVideoId(GUID)).toBe(GUID);
    expect(bunnyVideoId(`https://iframe.mediadelivery.net/embed/123456/${GUID}?token=x`)).toBe(GUID);
    expect(bunnyVideoId(`https://player.mediadelivery.net/embed/123456/${GUID}`)).toBe(GUID);
    expect(bunnyVideoId(`https://video.bunnycdn.com/play/123456/${GUID}`)).toBe(GUID);
    expect(bunnyVideoId('https://youtu.be/dQw4w9WgXcQ')).toBeNull();
  });

  test('normalises a Bunny link to the guid', () => {
    expect(parseVideo({ provider: 'bunny', videoId: `https://iframe.mediadelivery.net/embed/123/${GUID}` }))
      .toEqual({ provider: 'bunny', videoId: GUID });
    expect(() => parseVideo({ provider: 'bunny', videoId: 'https://youtu.be/dQw4w9WgXcQ' })).toThrow();
  });

  test('builds a Bunny player url without a token key', () => {
    const oldLibrary = process.env.BUNNY_LIBRARY_ID;
    const oldToken = process.env.BUNNY_TOKEN_KEY;
    process.env.BUNNY_LIBRARY_ID = '123456';
    delete process.env.BUNNY_TOKEN_KEY;

    const player = playerFor({ provider: 'bunny', videoId: GUID });
    expect(player.embedUrl).toBe(`https://iframe.mediadelivery.net/embed/123456/${GUID}`);

    if (oldLibrary === undefined) delete process.env.BUNNY_LIBRARY_ID;
    else process.env.BUNNY_LIBRARY_ID = oldLibrary;
    if (oldToken !== undefined) process.env.BUNNY_TOKEN_KEY = oldToken;
  });

  test('allows YouTube on a paid lecture too', async () => {
    const res = await request(app)
      .post(`/api/v1/training/courses/${paidCourse._id}/lessons`)
      .set({ Authorization: `Bearer ${token}` })
      .send({
        title: 'Paid YouTube lecture',
        isFree: false,
        video: { provider: 'youtube', videoId: 'https://youtu.be/dQw4w9WgXcQ' },
        durationSeconds: 210,
      })
      .expect(201);

    expect(res.body.video).toEqual({ provider: 'youtube', videoId: 'dQw4w9WgXcQ' });
    expect(res.body.isFree).toBe(false);
  }, 20000);

  test('still requires a duration for a YouTube lecture', async () => {
    const res = await request(app)
      .post(`/api/v1/training/courses/${paidCourse._id}/lessons`)
      .set({ Authorization: `Bearer ${token}` })
      .send({
        title: 'Paid YouTube without duration',
        isFree: false,
        video: { provider: 'youtube', videoId: 'dQw4w9WgXcQ' },
      })
      .expect(400);

    expect(res.body.message).toMatch(/durationSeconds/i);
  }, 20000);

  test('accepts a Bunny lecture on a paid course without a typed duration', async () => {
    const res = await request(app)
      .post(`/api/v1/training/courses/${paidCourse._id}/lessons`)
      .set({ Authorization: `Bearer ${token}` })
      .send({
        title: 'Paid Bunny lecture',
        isFree: false,
        video: { provider: 'bunny', videoId: `https://iframe.mediadelivery.net/embed/123/${GUID}` },
      })
      .expect(201);

    expect(res.body.video).toEqual({ provider: 'bunny', videoId: GUID });
    expect(res.body.durationSeconds).toBeUndefined();
  }, 20000);

  test('still allows YouTube on a free course', async () => {
    const res = await request(app)
      .post(`/api/v1/training/courses/${freeCourse._id}/lessons`)
      .set({ Authorization: `Bearer ${token}` })
      .send({
        title: 'Free YouTube lecture',
        isFree: true,
        video: { provider: 'youtube', videoId: 'https://youtu.be/dQw4w9WgXcQ' },
        durationSeconds: 210,
      })
      .expect(201);

    expect(res.body.video).toEqual({ provider: 'youtube', videoId: 'dQw4w9WgXcQ' });
  }, 20000);

  test('connects a lecture before the course has a price', async () => {
    const draftCourse = await makeCourse({ price: 0 });
    try {
      const res = await request(app)
        .post(`/api/v1/training/courses/${draftCourse._id}/lessons`)
        .set({ Authorization: `Bearer ${token}` })
        .send({
          title: 'Prepared paid lecture',
          isFree: false,
          video: { provider: 'bunny', videoId: GUID },
        })
        .expect(201);

      expect(res.body.isFree).toBe(false);
      expect(res.body.video).toEqual({ provider: 'bunny', videoId: GUID });
    } finally {
      await Lesson.deleteMany({ course: draftCourse._id });
      await Course.deleteOne({ _id: draftCourse._id });
    }
  }, 20000);

  test('the upload endpoint explains missing Bunny configuration', async () => {
    const res = await request(app)
      .post('/api/v1/training/upload/video')
      .set({ Authorization: `Bearer ${token}` })
      .field('courseId', String(paidCourse._id))
      .attach('video', Buffer.from('not a real video'), 'lesson.mp4')
      .expect(503);

    expect(res.body.code).toBe('BUNNY_NOT_CONFIGURED');
  }, 20000);
});
