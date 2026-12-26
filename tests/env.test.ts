import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnvFiles } from '../src/env.js';

describe('env files', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'env-files-'));
    vi.stubEnv('ENV_FILE', undefined);
    vi.stubEnv('AGENT_PROVIDER', 'mock');
    vi.stubEnv('OPENAI_MODEL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true });
  });

  it('fills unset variables from ENV_FILE and never replaces a real one', () => {
    const file = join(dir, 'made-up.env');
    writeFileSync(file, 'AGENT_PROVIDER=openai\nOPENAI_MODEL=from-file\n');
    vi.stubEnv('ENV_FILE', file);
    loadEnvFiles();
    expect(process.env.AGENT_PROVIDER).toBe('mock');
    expect(process.env.OPENAI_MODEL).toBe('from-file');
  });

  it('refuses an ENV_FILE that is not there', () => {
    vi.stubEnv('ENV_FILE', join(dir, 'missing.env'));
    expect(() => loadEnvFiles()).toThrow(/ENOENT/);
  });

  it('starts without a local .env, and refuses one it cannot read', () => {
    const load = vi.spyOn(process, 'loadEnvFile');
    load.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    });
    expect(() => loadEnvFiles()).not.toThrow();
    load.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    expect(() => loadEnvFiles()).toThrow(/EACCES/);
  });
});
