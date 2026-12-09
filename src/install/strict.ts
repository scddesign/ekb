// Strict or simple, as the hooks see it (ruling S1). Node built-ins only, so the PreToolUse hook can load it before the
// guard's verdict. claude.ts takes DENY and the settings path from here, so the rules exist in one place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The Claude Code user folder: CLAUDE_CONFIG_DIR, or ~/.claude. */
export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

const OWNER = ['review', 'review *', 'restore *--replace-live*'];
const CLIS = ['ekb', 'node *dist/cli/main.js', 'node *src/cli/main.ts'];
/**
 * The owner commands of the guard (owner decision 2026-12-08): review, restore --replace-live, uninstall and setup,
 * seventeen rules per tool, thirty-four in all. Ruling F17: the rules match command starts only; the guard is the
 * enforcement.
 */
export const DENY: string[] = ['Bash', 'PowerShell'].flatMap((tool) => [
  ...CLIS.flatMap((cli) => OWNER.map((s) => `${cli} ${s}`)),
  'ekb uninstall', 'ekb uninstall *', 'node *dist/cli/main.js uninstall*', 'node *src/cli/main.ts uninstall*',
  'ekb setup', 'ekb setup *', 'node *dist/cli/main.js setup*', 'node *src/cli/main.ts setup*',
].map((r) => `${tool}(${r})`));
/** Rules EKB 0.1 wrote for archive and gate override: strict setup takes them out, uninstall removes them too. */
export const RETIRED_DENY: string[] = ['Bash', 'PowerShell'].flatMap((tool) =>
  CLIS.flatMap((cli) => [`${cli} archive *`, `${cli} gate override *`]).map((r) => `${tool}(${r})`));

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Strict when the user settings.json denies at least one of EKB's rules; setup writes them only in strict mode. The
 * file is Claude Code's own protected settings, so an agent cannot switch the guard off by editing an EKB file.
 * Missing, unreadable, bad JSON or an unexpected shape: strict (fails closed).
 */
export function strictMode(): boolean {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(claudeDir(), 'settings.json'), 'utf8').replace(/^﻿/, ''));
    if (!isObj(raw)) return true;
    if (raw.permissions === undefined) return false;
    if (!isObj(raw.permissions)) return true;
    const deny = raw.permissions.deny;
    if (deny === undefined) return false;
    if (!Array.isArray(deny)) return true;
    return deny.some((r) => DENY.includes(r));
  } catch {
    return true;
  }
}
