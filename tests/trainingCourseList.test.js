import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import Course from '../src/Modal/Training/Course.js';
import Lesson from '../src/Modal/Training/Lesson.js';

let app;
let course;
let emptyCourse;

const GUID = '0f4e1f5a-1d3c-4c8e-9f2a-123456789abc';
const tag = `lesson-count-${uuidv4()}`;

const makeCourse = (title) => Course.create({
  category: 'free',
  format: 'series',
  title,
  description: 'Lesson count test',
  price: 0,
  status: 'published',
  publishAt: new Date(Date.now() - 60_000),
});

const makeLesson = (courseId, overrides = {}) => Lesson.create({
  course: courseId,
  title: `Lesson ${uuidv4()}`,
  video: { provider: 'bunny', videoId: GUID },
  status: 'published',
  publishAt: new Date(Date.now() - 60_000),
  ...overrides,
});

describe('Public course list lesson count', () => {
  beforeAll(async () => {
    const { default: appModule } = await import('../src/app.js');
    app = appModule;

    course = await makeCourse(`${tag} with lessons`);
    emptyCourse = await makeCourse(`${tag} without lessons`);

    await Promise.all([
      // Two live lessons should be counted.
      makeLesson(course._id),
      makeLesson(course._id),
      // Draft, scheduled and deleted lessons must not be counted.
      makeLesson(course._id, { status: 'draft', publishAt: null }),
      makeLesson(course._id, { publishAt: new Date(Date.now() + 86_400_000) }),
      makeLesson(course._id, { isDeleted: true }),
    ]);
  }, 60000);

  afterAll(async () => {
    const ids = [course?._id, emptyCourse?._id].filter(Boolean);
    if (ids.length) {
      await Lesson.deleteMany({ course: { $in: ids } });
      await Course.deleteMany({ _id: { $in: ids } });
    }
  }, 60000);

  test('returns lessonCount for each series course', async () => {
    const res = await request(app)
      .get(`/api/v1/training/courses?format=series&search=${encodeURIComponent(tag)}`)
      .expect(200);

    const byTitle = new Map(res.body.items.map((item) => [item.title, item]));
    expect(byTitle.get(`${tag} with lessons`).lessonCount).toBe(2);
    expect(byTitle.get(`${tag} without lessons`).lessonCount).toBe(0);
  }, 20000);
});
