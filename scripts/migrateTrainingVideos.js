// Copies old "trainingvideos" records into the new collections. Old data is not changed.
// Preview:  node scripts/migrateTrainingVideos.js
// Write:    node scripts/migrateTrainingVideos.js --apply
import 'dotenv/config';
import mongoose from 'mongoose';
import Provider from '../src/Modal/Training/Provider.js';
import Course from '../src/Modal/Training/Course.js';
import Lesson from '../src/Modal/Training/Lesson.js';
import { youtubeId } from '../src/Utils/training/video.js';

const apply = process.argv.includes('--apply');
await mongoose.connect(process.env.MONGO_URI);

const report = { free: 0, paidDraft: 0, alreadyDone: 0, skipped: [] };
let holder = await Provider.findOne({ slug: 'unassigned-migrated' });

for await (const old of mongoose.connection.collection('trainingvideos').find()) {
    const videoId = youtubeId(old.youtubeVideoId || old.link || '');
    const durationSeconds = Math.round(old.durationInMinutes ? old.durationInMinutes * 60 : old.duration || 0);
    if (!videoId || !old.title || durationSeconds < 1) {
        report.skipped.push(String(old._id));
        continue;
    }
    const existing = await Course.findOne({ legacyId: old._id });
    if (existing && await Lesson.exists({ course: existing._id })) { report.alreadyDone++; continue; }

    const free = old.accessType === 'free';
    report[free ? 'free' : 'paidDraft']++;
    if (!apply) continue;

    if (!free && !holder) {
        // Hidden placeholder: move these courses to the right master or company afterwards.
        holder = await Provider.create({ type: 'master', name: 'Unassigned (migrated)', slug: 'unassigned-migrated', isActive: false });
    }
    // Paid videos stay draft: they must be re-uploaded to the paid video host.
    const publish = free && !old.isDeleted && old.isActive !== false;
    const state = { status: publish ? 'published' : 'draft', publishAt: publish ? old.createdAt || new Date() : null };
    const text = String(old.description || old.title).slice(0, 1000);
    const course = existing || await Course.create({
        ...state, legacyId: old._id, category: free ? 'free' : 'masterclass', format: 'single',
        provider: free ? null : holder._id, title: String(old.title).slice(0, 150), description: text,
        thumbnail: old.thumbnail || null, tags: old.categories || [],
        price: free ? 0 : old.price || 0, isDeleted: Boolean(old.isDeleted), createdBy: old.instructor,
    });
    await Lesson.create({
        ...state, course: course._id, title: course.title, description: text,
        video: { provider: 'youtube', videoId }, durationSeconds, isFree: free, onlyOne: true,
    });
}

console.log(apply ? 'Migrated' : 'Preview only', report);
await mongoose.disconnect();
