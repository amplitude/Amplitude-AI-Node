/** The gitignored `.amplitude-ai/local.env` that `coding-agents init` writes, shared by the hook forwarders. */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Repo-relative path of the gitignored env file `coding-agents init` writes. */
export const LOCAL_ENV_PATH = '.amplitude-ai/local.env';

export const REPO_SETTINGS_PATH = '.amplitude-ai-settings.json';

export type LocalEnv = Record<string, string | undefined>;

/** Parses `KEY=value` lines (optional `export `, optional quotes). */
export function parseLocalEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '').trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    if (key) values[key] = value;
  }
  return values;
}

/** The nearest `.amplitude-ai/local.env` from `cwd` up to the repo root. */
export function findLocalEnv(cwd: string | undefined): string | null {
  return findRepoFile(cwd, LOCAL_ENV_PATH);
}

function findRepoFile(cwd: string | undefined, relativePath: string): string | null {
  if (!cwd) return null;
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, relativePath);
    if (existsSync(candidate)) return candidate;
    if (existsSync(join(dir, '.git'))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function localEnvTracking(path: string): 'tracked' | 'untracked' | 'unknown' {
  const result = spawnSync('git', ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', LOCAL_ENV_PATH], {
    cwd: dirname(dirname(path)),
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: 1000,
  });
  if (result.status === 0) return 'tracked';
  if (result.status === 1 && result.stderr?.includes('did not match any file')) return 'untracked';
  if (result.status === 128 && result.stderr?.includes('not a git repository')) return 'untracked';
  return 'unknown';
}

export function readLocalEnv(
  path: string | null,
  warn: (text: string) => void,
  tracking = path ? localEnvTracking(path) : undefined,
): string {
  if (!path) return '';
  if (tracking === 'tracked') {
    warn(`ignoring tracked local.env at ${path}`);
    return '';
  }
  if (tracking === 'unknown') warn(`could not check Git tracking for ${path}; reading local.env`);
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    warn(`could not read ${path}: ${error instanceof Error ? error.name : 'error'}`);
    return '';
  }
}

export function readRepoSettings(cwd: string | undefined): LocalEnv {
  const path = findRepoFile(cwd, REPO_SETTINGS_PATH);
  if (!path) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    const settings = value as LocalEnv;
    const mode = settings.AMPLITUDE_AI_CONTENT_MODE;
    const zone = settings.AMPLITUDE_SERVER_ZONE;
    return {
      ...(mode === 'metadata_only' || mode === 'full' ? { AMPLITUDE_AI_CONTENT_MODE: mode } : {}),
      ...(zone === 'EU' || zone === 'US' ? { AMPLITUDE_SERVER_ZONE: zone } : {}),
    };
  } catch {
    return {};
  }
}

export function mergeRepoSettings(env: LocalEnv, local: LocalEnv, shared: LocalEnv): LocalEnv {
  const merged: LocalEnv = { ...local };
  const localMode = local.AMPLITUDE_AI_CONTENT_MODE;
  const sharedMode = shared.AMPLITUDE_AI_CONTENT_MODE;
  if (sharedMode && (!localMode?.trim() || localMode.trim().toLowerCase() === 'full')) {
    merged.AMPLITUDE_AI_CONTENT_MODE = sharedMode;
  }
  const zone = env.AMPLITUDE_SERVER_ZONE || env.AMPLITUDE_REGION || shared.AMPLITUDE_SERVER_ZONE;
  if (zone) merged.AMPLITUDE_SERVER_ZONE = zone;
  for (const [key, value] of Object.entries(env)) if (value) merged[key] = value;
  return merged;
}

export function withLocalEnv(
  env: LocalEnv,
  cwd: string | undefined,
  stderr: (t: string) => void,
  label = 'codex',
): LocalEnv {
  const path = findLocalEnv(cwd);
  const local = parseLocalEnv(readLocalEnv(path, (warning) => stderr(`amplitude-ai hook ${label}: ${warning}\n`)));
  return mergeRepoSettings(env, local, label === 'codex' || label === 'cursor' ? readRepoSettings(cwd) : {});
}
