import { test } from 'node:test';
import assert from 'node:assert/strict';
import { influxLine, pushInfluxLines, singleLine } from '../src/metrics.ts';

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

test('singleLine: flattens whitespace (line protocol is newline-delimited)', () => {
  assert.equal(
    singleLine('boom\n  at step 4\tdetails = x'),
    'boom at step 4 details = x',
  );
});

test('singleLine: caps length with an ellipsis marker', () => {
  const long = singleLine('a'.repeat(300));
  assert.equal(long.length, 160);
  assert.ok(long.endsWith('...'));
});

test('failure telemetry line: success=0 with a sanitized error field', () => {
  const line = influxLine('gitlab_gamekeeper_run', { host: 'gitlab.epfl.ch' }, {
    success: 0,
    duration_ms: 4211,
    error: singleLine(' VictoriaMetrics write 403: forbidden\napply failed '),
  });
  assert.equal(
    line,
    'gitlab_gamekeeper_run,host=gitlab.epfl.ch ' +
      'success=0i,duration_ms=4211i,' +
      'error="VictoriaMetrics write 403: forbidden apply failed"',
  );
});
