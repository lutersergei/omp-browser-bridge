import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActDiff, SnapshotHistory } from '../omp/snapshot-diff.mjs';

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

test('an oversized diff falls back to the full window when it fits', () => {
  const h = new SnapshotHistory();
  h.observe('orders', snap('old order'), false, 12);
  assert.equal(h.observe('orders', snap('new order'), true, 12), 'new order');
  assert.match(h.observe('orders', snap('new order'), true, 80), /No changes/);
});

test('a window that cannot be fully delivered never replaces its previous baseline', () => {
  const h = new SnapshotHistory();
  h.observe('orders', snap('old order'), false, 12);
  assert.equal(h.observe('orders', snap('received order'), true, 12), 'received order');
  assert.equal(h.observe('orders', snap('received order'), true, 12), 'received order');
  assert.equal(h.observe('orders', snap('received order'), true, 80), '- 1: old order\n+ 1: received order');
});

test('createActDiff handles all four region presence transitions with allowMissing', async () => {
  const calls = [];
  // 1. Absent -> Present (modal opens)
  let seq = [{ missing: true }, snap('[1] textbox "City" = "Moscow"')];
  let d = createActDiff(async (p) => { calls.push(p); return seq.shift(); }, { selector: '.tree-popup' });
  await d.before();
  assert.equal(await d.after(), 'New snapshot baseline:\n[1] textbox "City" = "Moscow"');
  assert.equal(calls[0].allowMissing, true);

  // 2. Present -> Present (normal line diff)
  seq = [snap('City: old'), snap('City: new')];
  d = createActDiff(async () => seq.shift(), { selector: '.tree-popup' });
  await d.before();
  assert.equal(await d.after(), '- 1: City: old\n+ 1: City: new');

  // 3. Present -> Absent (modal closes)
  seq = [snap('[1] button "Save"'), { missing: true }];
  d = createActDiff(async () => seq.shift(), { selector: '.tree-popup' });
  await d.before();
  assert.equal(await d.after(), 'Snapshot region no longer matches the selector.');

  // 4. Absent -> Absent
  seq = [{ missing: true }, { missing: true }];
  d = createActDiff(async () => seq.shift(), { selector: '.tree-popup' });
  await d.before();
  assert.equal(await d.after(), 'Snapshot region absent before and after.');
});

test('createActDiff supports exact legacy unframed fallback and preserves real errors', async () => {
  // Legacy add-on without allowMissing throws exact error on unframed selector.
  let step = 0;
  const legacy = createActDiff(async () => {
    if (step++ === 0) throw new Error('No element matches selector .tree-popup');
    return snap('Opened popup');
  }, { selector: '.tree-popup' });
  await legacy.before();
  assert.equal(await legacy.after(), 'New snapshot baseline:\nOpened popup');

  // Framed request must NOT swallow legacy missing-selector error.
  const framed = createActDiff(async () => {
    throw new Error('No element matches selector .tree-popup');
  }, { selector: '.tree-popup', frameSelector: '#editor' });
  await assert.rejects(() => framed.before(), /No element matches selector \.tree-popup/);

  // Real CSS / pause / frame errors must fail before steps run and propagate after steps.
  const badCss = createActDiff(async () => {
    throw new Error("SyntaxError: '[' is not a valid selector");
  }, { selector: '[' });
  await assert.rejects(() => badCss.before(), /not a valid selector/);

  let afterStep = 0;
  const postErr = createActDiff(async () => {
    if (afterStep++ === 0) return snap('Before');
    throw new Error('Paused by user');
  }, { selector: '.tree-popup' });
  await postErr.before();
  await assert.rejects(() => postErr.after(), /Paused by user/);
});
