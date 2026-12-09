'use strict';

const assert = require('node:assert/strict');
const { validateImage } = require('./storage');

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const webp = Buffer.from('RIFF0000WEBP', 'ascii');

for (const [mimetype, buffer] of [
  ['image/jpeg', jpeg],
  ['image/png', png],
  ['image/webp', webp]
]) assert.doesNotThrow(() => validateImage({ mimetype, buffer }));

assert.throws(() => validateImage({ mimetype: 'image/jpeg', buffer: png }), { status: 400 });
assert.throws(() => validateImage({ mimetype: 'image/png', buffer: Buffer.from('not a png') }), { status: 400 });
assert.throws(() => validateImage({ mimetype: 'image/webp', buffer: jpeg }), { status: 400 });
assert.throws(() => validateImage({ mimetype: 'image/gif', buffer: jpeg }), { status: 400 });
assert.throws(() => validateImage({ mimetype: 'image/jpeg', buffer: Buffer.alloc(0) }), { status: 400 });
assert.throws(() => validateImage({ mimetype: 'image/jpeg', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) }), { status: 400 });

console.log('PASS image upload validation (JPEG/PNG/WebP signatures, MIME spoofing, empty and oversized files)');
