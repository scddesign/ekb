// Strict or simple, as the hooks see it (ruling S1). Node built-ins only, so the PreToolUse hook can load it before the
// guard's verdict. claude.ts takes DENY and the settings path from here, so the rules exist in one place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The Claude Code user folder: CLAUDE_CONFIG_DIR, or ~/.claude. */
export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

const OWNER = ['review', 'review *', 'archive *', 'restore *--replace-live*'];
const CLIS = ['ekb', 'node *dist/cli/main.js', 'node *src/cli/main.ts'];
/**
 * Ruling 9: sixteen rules per tool; ruling 5 (Phase 4b) adds three gate override rules at the end: nineteen per tool,
 * thirty-eight in all. A superset of the 4a rules, so setup adds only the missing ones and uninstall removes them all.
 * Ruling F17: the rules match command starts only; the guard is the enforcement.
 */
export const DENY: string[] = ['Bash', 'PowerShell'].flatMap((tool) => [
  ...CLIS.flatMap((cli) => OWNER.map((s) => `${cli} ${s}`)),
  'ekb uninstall', 'ekb uninstall *', 'node *dist/cli/main.js uninstall*', 'node *src/cli/main.ts uninstall*',
  ...CLIS.map((cli) => `${cli} gate override *`),
].map((r) => `${tool}(${r})`));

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
