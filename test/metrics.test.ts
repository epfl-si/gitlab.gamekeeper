import { test } from 'node:test';
import assert from 'node:assert/strict';
import { influxLine, pushInfluxLines } from '../src/metrics.ts';

test('influxLine: integers get the i suffix, floats stay bare, strings quote', () => {
  const line = influxLine('run', { host: 'gitlab.epfl.ch' }, {
    success: 1,
    duration_ms: 1234,
    hit_ratio: 0.25,
    note: 'all "good"',
  });
  assert.equal(
    line,
    'run,host=gitlab.epfl.ch success=1i,duration_ms=1234i,hit_ratio=0.25,note="all \\"good\\""',
  );
});

test('influxLine: escapes spaces, commas and equals in tags; string fields quote', () => {
  const line = influxLine('repo', { repo: 'a b,c=d' }, { note: 'x,y=z' });
  assert.equal(line, 'repo,repo=a\\ b\\,c\\=d note="x,y=z"');
});

test('influxLine: no tags → plain measurement', () => {
  assert.equal(influxLine('m', {}, { v: 1 }), 'm v=1i');
});

test('influxLine: booleans render bare', () => {
  assert.equal(influxLine('m', {}, { ok: true }), 'm ok=true');
});

test('pushInfluxLines: skips when URL empty (no network)', async () => {
  assert.equal(await pushInfluxLines('', ['m v=1i']), false);
  assert.equal(await pushInfluxLines(undefined, ['m v=1i']), false);
});
