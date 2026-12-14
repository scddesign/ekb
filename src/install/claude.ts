import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stamp } from '../db/backup.ts';
import { profileDir } from '../db/paths.ts';
import { isObject, objectAt, readJsonFile, refuseLink } from './files.ts';
import { claudeDir, DENY, RETIRED_DENY } from './strict.ts';

export { DENY, RETIRED_DENY };

/** Ruling 6: CLAUDE_CONFIG_DIR when set (settings, CLAUDE.md and .claude.json in it), else ~/.claude and ~/.claude.json. */
export function claudePaths(): { settings: string; claudeMd: string; claudeJson: string; skills: string } {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const base = claudeDir();
  return {
    settings: path.join(base, 'settings.json'),
    claudeMd: path.join(base, 'CLAUDE.md'),
    claudeJson: dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json'),
    skills: path.join(base, 'skills'),
  };
}

/** The skills setup installs, each from skill/<name>/SKILL.md in the package. */
export const SKILLS = ['ekb-integrate', 'ekb-browse', 'ekb-handover'] as const;
export type SkillName = (typeof SKILLS)[number];

/** Plan ruling 3: the packaged skill file, the folder it is installed in, and the installed file. */
export function skillPaths(packageRoot: string, name: SkillName = 'ekb-integrate'): { source: string; dir: string; file: string } {
  const dir = path.join(claudePaths().skills, name);
  return { source: path.join(packageRoot, 'skill', name, 'SKILL.md'), dir, file: path.join(dir, 'SKILL.md') };
}

/** The section setup adds to a handover skill of the user's own, so it defers to /ekb-handover in an EKB project. */
export const HANDOVER_POINTER = '## In an EKB project\n'
  + 'In a project with a `.ekb/project.json` in its main checkout, use the /ekb-handover skill instead of the steps in '
  + 'this skill: it writes the handoff as an EKB record and keeps one open handoff. This skill applies to other projects.';

/**
 * The user's own handover skills: ~/.claude/skills/<dir>/SKILL.md whose folder or `name:` says handover or handoff,
 * not EKB's, not a link. shortcut: matched by name only, not description; widen if a user's wrap-up skill is missed.
 */
export function handoverSkills(): string[] {
  const root = claudePaths().skills;
  const st = fs.lstatSync(root, { throwIfNoEntry: false });
  if (st === undefined || !st.isDirectory()) return [];
  const word = /hand-?(over|off)/i;
  return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !(SKILLS as readonly string[]).includes(d.name))
    .map((d) => path.join(root, d.name, 'SKILL.md'))
    .filter((f) => {
      const s = fs.lstatSync(f, { throwIfNoEntry: false });
      if (s === undefined || !s.isFile()) return false;
      const front = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(f, 'utf8'))?.[1] ?? '';
      const name = /^name:(.*)$/m.exec(front)?.[1] ?? '';
      return word.test(path.basename(path.dirname(f))) || word.test(name);
    });
}

export type SkillState = 'absent' | 'current' | 'stale' | 'foreign';

/**
 * Plan ruling 3. absent: no file. current: the bytes of the packaged file. stale: named as the skill, other bytes
 * (a missing packaged file is never current). foreign: any other SKILL.md. A link anywhere on the path is refused.
 */
export function skillState(packageRoot: string, name: SkillName = 'ekb-integrate'): SkillState {
  const { source, dir, file } = skillPaths(packageRoot, name);
  for (const p of [claudePaths().skills, dir, file]) refuseLink(p);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return 'absent';
  if (!st.isFile()) return 'foreign';
  const bytes = fs.readFileSync(file);
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(bytes.toString('utf8'));
  if (!front || !front[1]!.split(/\r?\n/).includes(`name: ${name}`)) return 'foreign';
  return fs.existsSync(source) && bytes.equals(fs.readFileSync(source)) ? 'current' : 'stale';
}

/** Where setup keeps the copies of the Claude files it is about to change. */
export const claudeBackupDir = (at: Date): string => path.join(profileDir(), 'backups', 'claude', stamp(at));

/** The installed entry point the hooks run (ruling 7): absolute, forward slashes. */
export function entryPoint(packageRoot: string): string {
  return path.resolve(packageRoot, 'dist', 'cli', 'main.js').replaceAll('\\', '/');
}

export type HookEvent = 'SessionStart' | 'PreToolUse' | 'PostToolUse' | 'SubagentStart' | 'Stop' | 'SubagentStop';
export const HOOK_EVENTS: HookEvent[] = ['SessionStart', 'PreToolUse', 'PostToolUse', 'SubagentStart', 'Stop', 'SubagentStop'];
type Hook = { type: 'command'; command: string; timeout: number; statusMessage?: string; onFailure?: 'block' };
type Group = { matcher?: string; hooks: Hook[] };

/**
 * The six hook groups setup writes, running `entry` by absolute path (ruling 7; spec 10.1; ruling F1). Only the
 * PreToolUse group blocks when its hook fails (Owner question 1).
 */
export function hooks(entry: string): Record<HookEvent, Group> {
  const cmd = (sub: string) => `node "${entry}" hook ${sub}`;
  return {
    SessionStart: { hooks: [{ type: 'command', command: cmd('session-start'), timeout: 10, statusMessage: 'Checking EKB reviews...' }] },
    PreToolUse: { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: cmd('pre-tool-use'), timeout: 30, onFailure: 'block' }] },
    PostToolUse: { matcher: 'mcp__ekb__.*', hooks: [{ type: 'command', command: cmd('post-tool-use'), timeout: 10 }] },
    SubagentStart: { hooks: [{ type: 'command', command: cmd('subagent-start'), timeout: 10 }] },
    Stop: { hooks: [{ type: 'command', command: cmd('stop'), timeout: 10 }] },
    SubagentStop: { hooks: [{ type: 'command', command: cmd('stop'), timeout: 10 }] },
  };
}

/** The Phase 4a shapes (ruling 22), carrying `command`; Phase 3's hand install had the same shapes. */
const PREVIOUS: Partial<Record<HookEvent, (command: string) => Group>> = {
  SessionStart: (command) => ({ matcher: 'startup|clear|resume',
    hooks: [{ type: 'command', command, timeout: 10, statusMessage: 'Checking EKB reviews...' }] }),
  PreToolUse: (command) => ({ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command, timeout: 10 }] }),
};

/** The Phase 3 hand-installed hooks (spec 10.2); group 1 is the package folder. */
export const LEGACY_HOOK = /^node "?([^"]*)[\\/]src[\\/]hooks[\\/](session-start|pre-tool-use)\.ts"?$/;
/** The current command shape, for any installed entry point (an npm prefix that moved is legacy); group 1 is the entry. */
const SHAPE = /^node "([^"]*[\\/]dist[\\/]cli[\\/]main\.js)" hook (session-start|pre-tool-use|post-tool-use|subagent-start|stop)$/;
/** Ruling F2: `stop` serves both Stop and SubagentStop. */
const EVENTS: Record<string, HookEvent[]> = { 'session-start': ['SessionStart'], 'pre-tool-use': ['PreToolUse'],
  'post-tool-use': ['PostToolUse'], 'subagent-start': ['SubagentStart'], stop: ['Stop', 'SubagentStop'] };

/** Final review I1: a package folder is EKB's when its package.json is named ekb. */
function isEkbPackage(dir: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'ekb';
  } catch {
    return false;
  }
}

/**
 * The events an EKB hook command serves; empty when the command is not ours. A command for another path than `entry`
 * is ours only when the package beside it is named ekb (final review I1): another tool's look-alike is never claimed.
 */
function eventsOf(command: unknown, entry: string): HookEvent[] {
  if (typeof command !== 'string') return [];
  const s = SHAPE.exec(command);
  if (s) {
    const ours = s[1]!.replaceAll('\\', '/') === entry || isEkbPackage(path.resolve(s[1]!, '..', '..', '..'));
    return ours ? EVENTS[s[2]!]! : [];
  }
  const l = LEGACY_HOOK.exec(command);
  return l && isEkbPackage(l[1]!) ? EVENTS[l[2]!]! : [];
}

const commandsOf = (group: unknown): unknown[] =>
  isObject(group) && Array.isArray(group.hooks) ? group.hooks.map((h: unknown) => (isObject(h) ? h.command : undefined)) : [];

/**
 * current: equals hooks(entry)[event]. legacy: its one command, an EKB command for this event (Phase 3 or another
 * entry path), swapped for the current one, gives the current group or a PREVIOUS shape. changed: holds an EKB command
 * but is neither. null: not ours.
 */
export function ownHook(event: HookEvent, group: unknown, entry: string): 'current' | 'legacy' | 'changed' | null {
  const cur = hooks(entry)[event];
  if (isDeepStrictEqual(group, cur)) return 'current';
  const cmds = commandsOf(group);
  if (!cmds.some((c) => eventsOf(c, entry).length > 0)) return null;
  if (cmds.length === 1 && eventsOf(cmds[0], entry).includes(event)) {
    const command = cur.hooks[0]!.command;
    const g = structuredClone(group) as Group;
    g.hooks[0]!.command = command;
    if (isDeepStrictEqual(g, cur) || isDeepStrictEqual(g, PREVIOUS[event]?.(command))) return 'legacy';
  }
  return 'changed';
}

type HookState = 'current' | 'legacy' | 'changed' | 'absent';
/** The state of the first EKB group of each event in the user settings; absent everywhere when they cannot be read. */
export function hookStates(entry: string): Record<HookEvent, HookState> {
  const out = Object.fromEntries(HOOK_EVENTS.map((ev) => [ev, 'absent'])) as Record<HookEvent, HookState>;
  try {
    const f = readJsonFile(claudePaths().settings);
    const hk = objectAt(f.data, 'hooks', f.file);
    for (const ev of HOOK_EVENTS) {
      const list: unknown[] = Array.isArray(hk[ev]) ? hk[ev] : [];
      for (const g of list) {
        const s = ownHook(ev, g, entry);
        if (s !== null) { out[ev] = s; break; }
      }
    }
  } catch { /* unreadable settings: absent everywhere */ }
  return out;
}

/** Spec 10.4. */
export const NOTE = [
  'When a folder has `.ekb/project.json`, follow its EKB policy section.',
  'Knowledge that applies to every project stays in the global `~/.claude/CLAUDE.md`, which every project reads.',
  'Otherwise follow the existing instructions.',
].join('\n');

/** Earlier wordings of NOTE: still EKB's own, so setup replaces them and uninstall removes them. */
export const PREVIOUS_NOTES: readonly string[] = [[
  'When a folder has `.ekb/project.json`, follow its EKB policy section.',
  'When a global EKB database exists, global knowledge goes there.',
  'Otherwise follow the existing instructions.',
].join('\n')];

export const MCP_ADD = ['mcp', 'add', '--scope', 'user', 'ekb', '--', 'ekb-mcp'];
export const MCP_REMOVE = ['mcp', 'remove', '--scope', 'user', 'ekb'];

/** The user-scope ekb server in .claude.json: absent, ours (ekb-mcp, or the cmd /c fallback form) or someone else's. */
export function userMcp(): 'absent' | 'ours' | 'foreign' {
  const f = readJsonFile(claudePaths().claudeJson);
  const v = objectAt(f.data, 'mcpServers', f.file).ekb;
  if (v === undefined) return 'absent';
  if (!isObject(v)) return 'foreign';
  const args = v.args ?? [];
  const ours = (v.command === 'ekb-mcp' && isDeepStrictEqual(args, []))
    || (v.command === 'cmd' && isDeepStrictEqual(args, ['/c', 'ekb-mcp']));
  return ours ? 'ours' : 'foreign';
}

/** The Phase 3 .mcp.json entry: node and one path ending /src/mcp/main.ts, nothing else. */
export function isLegacyMcp(v: unknown): boolean {
  return isObject(v) && isDeepStrictEqual(Object.keys(v).sort(), ['args', 'command']) && v.command === 'node'
    && Array.isArray(v.args) && v.args.length === 1 && typeof v.args[0] === 'string'
    && v.args[0].replaceAll('\\', '/').endsWith('/src/mcp/main.ts');
}

/** True for a copy installed by npm: the path ends in node_modules/ekb, either separator, any case. */
export function isInstalledCopy(root: string): boolean {
  return /[\\/]node_modules[\\/]ekb[\\/]?$/i.test(root);
}

/** Ruling 7: EKB hook commands in the user settings whose entry point does not exist (the guard would be off). */
export function missingHookEntries(): string[] {
  const f = readJsonFile(claudePaths().settings);
  const out: string[] = [];
  for (const groups of Object.values(objectAt(f.data, 'hooks', f.file))) {
    if (!Array.isArray(groups)) continue;
    for (const c of groups.flatMap(commandsOf)) {
      const m = typeof c === 'string' ? SHAPE.exec(c) : null;
      if (m && !fs.existsSync(m[1]!)) out.push(`EKB hook entry point does not exist: ${m[1]}; reinstall ekb or run ekb setup again`);
    }
  }
  return out;
}
