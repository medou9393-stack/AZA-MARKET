'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'admin.js'), 'utf8');
const pointOfSale = source.indexOf('// Point of sale');
const paintStart = source.indexOf('function paint(){', pointOfSale);
const addStart = source.indexOf('function add(id)', paintStart);

assert.notEqual(pointOfSale, -1, 'POS section should exist');
assert.notEqual(paintStart, -1, 'POS basket renderer should exist');
assert.ok(addStart > paintStart, 'POS basket renderer should have a clear end');
const paint = source.slice(paintStart, addStart);

assert.match(paint, /name\.textContent\s*=\s*String\(i\.product\.name_ar/);
assert.doesNotMatch(paint, /innerHTML|insertAdjacentHTML/);
assert.doesNotMatch(paint, /\$\{\s*i\.product\.name_ar/);

const storefront = fs.readFileSync(path.join(__dirname, 'store.js'), 'utf8');
const storefrontPaintStart = storefront.indexOf('function paint(){');
const storefrontChangeStart = storefront.indexOf('function change(id,qty)', storefrontPaintStart);

assert.notEqual(storefrontPaintStart, -1, 'storefront cart renderer should exist');
assert.ok(storefrontChangeStart > storefrontPaintStart, 'storefront cart renderer should have a clear end');
const storefrontPaint = storefront.slice(storefrontPaintStart, storefrontChangeStart);

assert.match(storefrontPaint, /name\.textContent\s*=\s*String\(i\.product\.name_ar/);
assert.doesNotMatch(storefrontPaint, /innerHTML|insertAdjacentHTML/);
assert.doesNotMatch(storefrontPaint, /\$\{\s*i\.product\.name_ar/);

console.log('PASS POS and storefront carts render product names as text, not HTML');
