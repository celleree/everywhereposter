import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

it('checks OAuth MCP scope isolation and redaction of files and post batches in logs and replies', () => {
  const child = spawnSync(process.execPath, [
    '-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register',
    'tests/copy-generation/fixtures/oauth-transport.cjs',
  ], {
    cwd: resolve(__dirname, '../..'), encoding: 'utf8', timeout: 60000,
    env: { ...process.env, REDIS_URL: '', DATABASE_URL: '',
      NEXT_PUBLIC_BACKEND_URL: 'https://server.test/api', FRONTEND_URL: 'https://server.test',
      TS_NODE_PROJECT: 'tsconfig.base.json', TS_NODE_COMPILER_OPTIONS: '{"module":"commonjs"}',
    },
  });
  if (child.error) throw child.error;
  const output = child.stdout + child.stderr;
  expect(output).not.toMatch(/unpublished-fixture-caption|private-dependency-detail|confirmationId|argsJson/);
  expect(output).toContain('OAuth MCP wire assertions passed');
  expect(child.status).toBe(0);
}, 65000);
