import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare } from './compare-tasks.mjs';
import { changedPaths, context, features, plan, select } from './feature.mjs';

test('every mapped source, dependency, config and spec exists and has a runner', () => {
  for (const name of Object.keys(features)) {
    const { sources, tests, rules } = context(name);
    assert.ok(sources.length && rules.length && tests.length);
    assert.deepEqual(new Set(plan([name]).flatMap(args => args.slice(4))), new Set(tests));
  }
  assert.throws(() => context('constructor'), /Unknown feature/);
});

test('shared paths select every owner, group by config, deduplicate specs and report gaps', () => {
  const { names, unmapped } = select([
    'postiz-app/apps/frontend/src/components/new-launch/composer.draft.recovery.tsx',
    'AGENTS.md',
  ]);
  assert.deepEqual(names.sort(), ['composer-publish', 'composer-recovery']);
  assert.deepEqual(unmapped, ['AGENTS.md']);
  const commands = plan(names);
  assert.equal(commands.length, 2);
  const paths = commands.flatMap(args => args.slice(4));
  assert.equal(paths.length, new Set(paths).size);
  assert.ok(paths.includes('tests/published-posts/publishing-submission.spec.ts'));
  assert.deepEqual(select(['README.md']).names, []);
});

test('changed paths include branch commits, both sides of moves, index, worktree and untracked files', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ep-feature-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd });
  const write = (file, value = file) => writeFileSync(join(cwd, file), value);
  git('init', '-q');
  write('original');
  write('worktree');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('committed');
  git('add', '.');
  git('commit', '-qm', 'change');
  renameSync(join(cwd, 'original'), join(cwd, 'new name'));
  git('add', '.');
  write('worktree', 'edited');
  write('untracked\nfile');
  assert.deepEqual(changedPaths(cwd), new Set(['original', 'new name', 'committed', 'worktree', 'untracked\nfile']));
});

test('bad input cannot invoke Jest or return a successful check', () => {
  const entry = fileURLToPath(new URL('feature.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [entry, 'test', '--all'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown feature/);
});

test('compare matched work without estimating missing measurements or echoing private data', () => {
  const baseline = { classId: 'composer', checkId: 'unit', durationMs: 42, reviewFindings: 1, repairCount: 0 };
  const candidate = { ...baseline, durationMs: 22, reviewFindings: 0, output_tokens: 20, private: 'omitted' };
  const result = compare({ baseline, candidate });
  assert.equal(result.durationMs.change, -20);
  assert.equal(result.reviewFindings.change, -1);
  assert.equal(result.repairCount.change, 0);
  assert.deepEqual(result.output_tokens, { before: null, after: 20, change: null });
  assert.equal(result.private, undefined);
  for (const invalid of [{ classId: 'other' }, { checkId: 'other' }, { input_tokens: -1 }]) {
    assert.throws(() => compare({ baseline, candidate: { ...candidate, ...invalid } }));
  }
});
