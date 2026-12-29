// Local navigation and focused checks only. The map never grants edit scope.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const app = resolve(here, '../../postiz-app');
export const features = JSON.parse(readFileSync(join(here, 'features.json'), 'utf8'));
const suites = {
  frontend: 'jest.post-set-review.config.cjs',
  'published-posts': 'jest.published-posts.config.cjs',
};

function suite(test) {
  const [, folder, extension] = /^tests\/(frontend|published-posts)\/.+\.spec\.(tsx?)$/.exec(test) ?? [];
  if (!folder || extension !== (folder === 'frontend' ? 'tsx' : 'ts')) {
    throw new Error(`No focused suite for ${test}`);
  }
  return suites[folder];
}

export function context(name) {
  if (!Object.hasOwn(features, name)) throw new Error(`Unknown feature. Choose ${Object.keys(features).join(', ')}`);
  const feature = features[name];
  const configs = [...new Set(feature.tests.map(suite))];
  if (!configs.length) throw new Error(`No tests for ${name}`);
  for (const path of [...feature.sources, ...feature.dependencies, ...feature.tests, ...configs]) {
    if (!/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..') ||
        !statSync(join(app, path), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Invalid or missing path for ${name}: ${path}`);
    }
  }
  return { name, root: 'postiz-app', ...feature, configs, command: `pnpm agent:test ${name}` };
}

export function changedPaths(cwd = resolve(app, '..')) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const base = git('merge-base', 'origin/main', 'HEAD').trim();
  return new Set([
    git('diff', '--name-only', '--no-renames', '-z', base, '--'),
    git('ls-files', '--others', '--exclude-standard', '--full-name', '-z'),
  ].flatMap(raw => raw.split('\0').filter(Boolean)));
}

export function select(paths) {
  const selected = new Set();
  const unmapped = [];
  for (const path of paths) {
    const matches = Object.entries(features).filter(([, f]) =>
      [...f.sources, ...f.dependencies, ...f.tests, ...f.tests.map(suite)]
        .some(file => path === 'postiz-app/' + file));
    if (!matches.length) unmapped.push(path);
    for (const [name] of matches) selected.add(name);
  }
  return { names: [...selected], unmapped };
}

export function plan(names) {
  const tests = new Set(names.flatMap(name => context(name).tests));
  return Object.values(suites).flatMap(config => {
    const paths = [...tests].filter(path => suite(path) === config);
    return paths.length ? [['--config', config, '--runInBand', '--runTestsByPath', ...paths]] : [];
  });
}

function main([action, name, ...extra]) {
  if (action === 'context' && !name) return console.log(Object.keys(features).join('\n'));
  if (extra.length || !name || !['context', 'test'].includes(action)) {
    throw new Error('Use pnpm agent:context [feature] or pnpm agent:test <feature|--changed>');
  }
  if (action === 'context') return console.log(JSON.stringify(context(name), null, 2));
  const { names, unmapped } = name === '--changed' ? select(changedPaths()) : { names: [name], unmapped: [] };
  if (unmapped.length) console.warn('Outside focused coverage:', JSON.stringify(unmapped));
  if (!names.length) throw new Error('No mapped changes. No tests ran. Choose a feature explicitly.');
  const start = performance.now();
  const commands = plan(names);
  console.log('Focused checks:', names.join(', '));
  for (const args of commands) {
    console.log('jest', ...args);
    const result = spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', ...args], {
      cwd: app, stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
  console.log(`Focused checks ${process.exitCode ? 'failed' : 'passed'} in ${Math.round(performance.now() - start)} ms`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
