/**
 * Sanity checks for the unclaimed-listing pure helpers.
 * Run with: npm run verify:listing
 * No database connection is needed.
 */
import {
  normalizePhone,
  normalizeName,
  nameSimilarity,
  phoneVariants,
  scoreDataQuality,
} from '../src/services/listingCreateService.js';

let passed = 0;
let failed = 0;

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name}\n       expected ${JSON.stringify(expected)}\n       got      ${JSON.stringify(actual)}`);
  }
}

console.log('Phone normalization');
check('10-digit mobile', normalizePhone('9876543210'), {
  phone: '+919876543210', phoneType: 'MOBILE', error: null,
});
check('+91 spaced mobile', normalizePhone('+91 98765 43210'), {
  phone: '+919876543210', phoneType: 'MOBILE', error: null,
});
check('leading zero mobile', normalizePhone('09876543210'), {
  phone: '+919876543210', phoneType: 'MOBILE', error: null,
});
check('Excel scientific', normalizePhone('9.87654321E+09'), {
  phone: '+919876543210', phoneType: 'MOBILE', error: null,
});
check('invalid short', normalizePhone('12345'), {
  phone: null, phoneType: 'INVALID', error: 'INVALID_PHONE',
});
check('missing', normalizePhone(''), {
  phone: null, phoneType: 'MISSING', error: 'MISSING_PHONE',
});
check(
  'legacy variants include 10-digit',
  phoneVariants('+919876543210').includes('9876543210'),
  true
);
check(
  'legacy variants include +91',
  phoneVariants('9876543210').includes('+919876543210'),
  true
);

console.log('Name normalization / similarity');
check('normalize legal suffix', normalizeName('The Style Salon Pvt. Ltd.'), 'style salon');
check('normalize punctuation', normalizeName('  Glamour & Style!! '), 'glamour style');
check('same name similarity', nameSimilarity('Style Salon', 'Style Salon'), 1);
check(
  'typo similarity > 0.85',
  nameSimilarity('Style Salon', 'Style Saloon') > 0.85,
  true
);
check('unrelated similarity low', nameSimilarity('Royal Cuts', 'Green Grocery') < 0.5, true);

console.log('Data quality');
check(
  'full record = 100',
  scoreDataQuality({
    name: 'Style Salon',
    phone: '+919876543210',
    phoneType: 'MOBILE',
    address: { address_line: 'Main Road', city: 'Patna', pincode: '800001' },
    lat: 25.6,
    lng: 85.1,
    image_path: 'https://img/x.jpg',
  }),
  100
);
check('minimal record', scoreDataQuality({ name: 'AB' }), 20);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
