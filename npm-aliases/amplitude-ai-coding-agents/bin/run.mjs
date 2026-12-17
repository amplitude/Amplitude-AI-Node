#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = import.meta.resolve('@amplitude/ai');
const target = fileURLToPath(new URL('../bin/amplitude-ai-coding-agents.mjs', entry));
const result = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
