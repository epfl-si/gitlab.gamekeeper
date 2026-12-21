import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  repoFromPath,
  aggregateByRepo,
  escapeRepoForRegex,
  selectRepos,
  buildArchivePathRegex,
} from '../src/regex.ts';

test('repoFromPath handles all four archive formats and query strings', () => {
  assert.equal(repoFromPath('/pizarro/qemu/-/archive/abc/repo.tar.gz'), 'pizarro/qemu');
  assert.equal(repoFromPath('/pizarro/qemu/-/archive/abc/repo.zip'), 'pizarro/qemu');
  assert.equal(
    repoFromPath('/cs233-introml/shared/project-ms1/-/archive/abc/repo.tar.gz?path=src/methods/__pycache__'),
    'cs233-introml/shared/project-ms1',
  );
  assert.equal(repoFromPath('/-/archive/abc/x.tar.gz'), null); // no repo
  assert.equal(repoFromPath('/pizarro/qemu'), null); // not an archive path
});

test('aggregateByRepo sums path counts per repo', () => {
  const counts = aggregateByRepo([
    { clientRequestPath: '/a/b/-/archive/x/x.tar.gz', requests: 10 },
    { clientRequestPath: '/a/b/-/archive/y/y.tar.gz', requests: 5 },
    { clientRequestPath: '/c/d/-/archive/z/z.zip', requests: 3 },
    { clientRequestPath: '/nonsense', requests: 100 }, // filtered out
  ]);
  assert.equal(counts.get('a/b'), 15);
  assert.equal(counts.get('c/d'), 3);
  assert.equal(counts.size, 2);
});

test('escapeRepoForRegex neutralises dots', () => {
  assert.equal(escapeRepoForRegex('spc/public/meq/meq-2.1'), 'spc/public/meq/meq-2\\.1');
  assert.equal(escapeRepoForRegex('plain/repo'), 'plain/repo');
});

test('selectRepos: threshold, visibility, sort, cap', () => {
  const counts = new Map([
    ['heavy/private', 1000],
    ['heavy/public', 900],
    ['light/public', 800],
    ['tiny/public', 5],
    ['other/public', 700],
  ]);
  const visibility = new Map([
    ['heavy/private', false],
    ['heavy/public', true],
    ['light/public', true],
    ['tiny/public', true],
    ['other/public', true],
  ]);
  const selected = selectRepos(counts, visibility, 500, 2);
  assert.deepEqual(selected, ['heavy/public', 'light/public']);
});

test('buildArchivePathRegex: empty → null', () => {
  assert.equal(buildArchivePathRegex([]), null);
});

test('buildArchivePathRegex: shape matches the qemu-style URL and escapes dots', () => {
  const regex = buildArchivePathRegex(['pizarro/qemu', 'spc/public/meq/meq-2.1']);
  assert.equal(
    regex,
    '^/(pizarro/qemu|spc/public/meq/meq-2\\.1)/-/archive/[0-9a-f]{40}/',
  );
  const matcher = new RegExp(regex);
  assert.ok(matcher.test('/pizarro/qemu/-/archive/0123456789abcdef0123456789abcdef01234567/repo.tar.gz'));
  // Branch archives must NOT match (mutable content):
  assert.ok(!matcher.test('/pizarro/qemu/-/archive/main/repo.tar.gz'));
  // A non-listed repo must NOT match:
  assert.ok(!matcher.test('/rcp/kubernetes/flux/-/archive/0123456789abcdef0123456789abcdef01234567/x.tar.gz'));
  // Non-SHA (39 hex) must NOT match:
  assert.ok(!matcher.test('/pizarro/qemu/-/archive/0123456789abcdef0123456789abcdef0123456/x.tar.gz'));
});
