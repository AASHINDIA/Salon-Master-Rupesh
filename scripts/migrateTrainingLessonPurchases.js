// Backfills the single-lecture purchase fields and fixes the purchase index.
//
// Old course purchases have no `lesson` and no `scope`; they are treated as
// course purchases by the API, but the unique index used to be (user, course),
// which would block buying a lecture. This script drops that index, sets the
// defaults and syncs the new (user, course, lesson) index.
//
// Preview:  node scripts/migrateTrainingLessonPurchases.js
// Write:    node scripts/migrateTrainingLessonPurchases.js --apply
import 'dotenv/config';
import mongoose from 'mongoose';
import Lesson from '../src/Modal/Training/Lesson.js';
import { Purchase } from '../src/Modal/Training/Engagement.js';

const apply = process.argv.includes('--apply');
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) throw new Error('MONGODB_URI is not set');
await mongoose.connect(uri);

const indexes = await Purchase.collection.indexes().catch(() => []);
const legacy = indexes.find((index) => index.unique
    && JSON.stringify(index.key) === JSON.stringify({ user: 1, course: 1 }));

const [missingScope, missingLesson, missingPrice] = await Promise.all([
    Purchase.countDocuments({ scope: { $exists: false } }),
    Purchase.countDocuments({ lesson: { $exists: false } }),
    Lesson.countDocuments({ price: { $exists: false } }),
]);

console.log('training lesson purchases migration');
console.log('  legacy (user, course) unique index :', legacy ? legacy.name : 'not found');
console.log('  purchases missing scope            :', missingScope);
console.log('  purchases missing lesson           :', missingLesson);
console.log('  lessons missing price              :', missingPrice);

if (!apply) {
    console.log('\nPreview only. Re-run with --apply to write the changes.');
} else {
    if (legacy) {
        await Purchase.collection.dropIndex(legacy.name).catch((e) => {
            console.warn('  could not drop legacy index:', e.message);
        });
        console.log('  dropped legacy index');
    }
    const [purchases, lessons] = await Promise.all([
        Purchase.updateMany({ $or: [{ lesson: { $exists: false } }, { scope: { $exists: false } }] }, [
            {
                $set: {
                    lesson: { $ifNull: ['$lesson', null] },
                    scope: { $ifNull: ['$scope', 'course'] },
                },
            },
        ]),
        Lesson.updateMany({ price: { $exists: false } }, { $set: { price: 0 } }),
    ]);
    console.log('  purchases updated:', purchases.modifiedCount);
    console.log('  lessons updated  :', lessons.modifiedCount);

    await Purchase.syncIndexes();
    await Lesson.syncIndexes();
    console.log('  indexes synced');
}

await mongoose.disconnect();
