import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SnapshotHistory } from '../omp/snapshot-diff.mjs';

const snap = (text, documentId = 'a') => ({ text, documentId, url: 'https://example.test/orders' });

test('filtering reports removed duplicates and changed count without echoing stable text', () => {
  const h = new SnapshotHistory();
  h.observe('orders', snap('count: 3\npending\npending\npaid'), false);
  assert.equal(h.observe('orders', snap('count: 2\npending\npaid'), true), '- 1: count: 3\n- 3: pending\n+ 1: count: 2');
  assert.match(h.observe('orders', snap('count: 2\npaid\npending'), true), /reordered; current window:\ncount: 2\npaid\npending/);
});

test('reload at the same URL and another region never expose stale rows', () => {
  const h = new SnapshotHistory();
  h.observe('orders', snap('old patient'), true);
  assert.equal(h.observe('orders', snap('new patient', 'b'), true), 'New snapshot baseline:\nnew patient');
  assert.equal(h.observe('history', snap('more', 'b'), true), 'New snapshot baseline:\nmore');
  assert.match(h.observe('orders', snap('new patient', 'b'), true), /No changes/);
});
