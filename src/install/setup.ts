import fs from 'node:fs';
import path from 'node:path';
import type { Io } from '../cli/io.ts';
import { openGlobalDb } from '../db/open.ts';
import { globalDbPath, profileDir } from '../db/paths.ts';
import { EkbError } from '../repo/errors.ts';
import { readMachineConfig } from '../services/context.ts';
import { claudeBackupDir, claudePaths, DENY, RETIRED_DENY, entryPoint, HOOK_EVENTS, type HookEvent, hooks, MCP_ADD, NOTE, ownHook, PREVIOUS_NOTES, SKILLS, skillPaths, skillState, userMcp, handoverSkills, HANDOVER_POINTER } from './claude.ts';
import { strictMode } from './strict.ts';
import { arrayAt, blockOf, type Change, isObject, objectAt, type Plan, readJsonFile, keepCopy, prune, refuseLink, saveJsonFile, withBlock, writeAtomic } from './files.ts';

const MCP_HINT = 'run: claude mcp add --scope user ekb -- ekb-mcp';

/** ekb setup (spec 9.1): every read and refusal happens here; apply makes the changes in this order. */
export function planSetup(o: { global?: 'on' | 'off'; strict?: 'on' | 'off'; skip: string[] }, io: Pick<Io, 'exec' | 'packageRoot'>, at: Date = new Date()): Plan {
  const changes: Change[] = [];
  const kept: { file: string; index: number }[] = []; // existing files to copy first, with their first change
  const warnings: string[] = [];
  const writes: (() => void)[] = [];
  const entry = entryPoint(io.packageRoot);
  if (!fs.existsSync(entry)) {
    throw new EkbError('VALIDATION', `the entry point the hooks would run does not exist: ${entry}`, 'reinstall the package, then run setup again');
  }
  const onPath = (process.env.PATH ?? '').split(path.delimiter)
    .some((d) => d !== '' && ['ekb', 'ekb.cmd', 'ekb.exe'].some((n) => fs.existsSync(path.join(d, n))));
  if (!onPath) warnings.push('ekb is not on PATH; run it from a shell with the npm prefix on PATH');

  // 1. The machine config.
  const cfg = readJsonFile(path.join(profileDir(), 'config.json'));
  if (cfg.exists) readMachineConfig();
  // Owner 2026-12-06: a new computer starts with the global database off; an existing config keeps its value.
  const enabled = o.global === undefined ? (cfg.exists ? (cfg.data.global?.enabled ?? true) : false) : o.global === 'on';
  // Simple mode is the default for a new computer; a config written before the setting existed was strict.
  // Final review I1: an agent can write config.json, so a plain run never takes a strict install (EKB deny rules in the
  // settings, ruling S1) to simple; only an explicit --strict off does.
  const installed = fs.existsSync(claudePaths().settings) && strictMode();
  const strict = o.strict === undefined ? installed || (cfg.data.strict ?? cfg.exists) : o.strict === 'on';
  if (o.strict === 'on' && o.skip.includes('hooks')) {
    warnings.push('--strict on with --skip hooks installs no deny rules and no receipts hook, so nothing is enforced; run setup without --skip hooks');
  }
  if (!cfg.exists) {
    cfg.data = { global: { enabled }, backup: { copyTo: null }, strict };
    changes.push({ action: 'create', target: cfg.file, what: `global.enabled = ${enabled}, backup.copyTo = null, strict = ${strict}` });
  } else {
    if (o.global !== undefined && cfg.data.global?.enabled !== enabled) {
      cfg.data.global = { ...objectAt(cfg.data, 'global', cfg.file), enabled };
      changes.push({ action: 'replace', target: cfg.file, what: `global.enabled = ${enabled}` });
    }
    if (cfg.data.strict !== strict) {
      cfg.data.strict = strict;
      changes.push({ action: 'replace', target: cfg.file, what: `strict = ${strict}` });
    }
  }
  if (changes.length > 0) writes.push(() => saveJsonFile(cfg));

  // 2. The global database; off never deletes it.
  if (enabled && !fs.existsSync(globalDbPath())) {
    changes.push({ action: 'create', target: globalDbPath(), what: 'the global database' });
    writes.push(() => openGlobalDb().close());
  }

  // 3. Hooks and deny rules in the user settings.
  if (!o.skip.includes('hooks')) {
    const st = readJsonFile(claudePaths().settings);
    const hk = objectAt(st.data, 'hooks', st.file);
    const perms = objectAt(st.data, 'permissions', st.file);
    const deny = arrayAt(perms, 'deny', st.file);
    const lists = HOOK_EVENTS.filter((ev) => strict || ev !== 'PostToolUse').map((ev) => [ev, arrayAt(hk, ev, `hooks in ${st.file}`)] as const);
    const before = changes.length;
    for (const [ev, list] of lists) planHooks(ev, list, entry, hk, st.file, changes);
    const missing = strict ? DENY.filter((r) => !deny.includes(r)) : [];
    const retired = strict ? deny.filter((r) => RETIRED_DENY.includes(r as string)) : [];
    if (retired.length > 0) {
      changes.push({ action: 'remove', target: st.file, what: `permissions.deny: ${retired.length} retired rules` });
    }
    if (missing.length > 0) {
      changes.push({ action: 'add', target: st.file, what: `permissions.deny: ${missing.length} rules` });
    }
    if (retired.length > 0 || missing.length > 0) {
      perms.deny = [...deny.filter((r) => !RETIRED_DENY.includes(r as string)), ...missing];
    }
    // Simple mode: take out what strict put in, only what EKB owns (the uninstall checks).
    const ekbRule = (r: unknown) => DENY.includes(r as string) || RETIRED_DENY.includes(r as string);
    const drop = strict ? [] : deny.filter(ekbRule);
    let dropped = drop.length > 0;
    if (dropped) {
      perms.deny = deny.filter((r) => !ekbRule(r));
      changes.push({ action: 'remove', target: st.file, what: `permissions.deny: ${drop.length} rules` });
    }
    if (!strict) {
      const list = arrayAt(hk, 'PostToolUse', `hooks in ${st.file}`);
      const keep = list.filter((g) => {
        const s = ownHook('PostToolUse', g, entry);
        if (s === 'changed') changes.push({ action: 'left alone', target: st.file, what: `hooks.PostToolUse: a group changed by hand: ${JSON.stringify(g)}` });
        if (s !== 'current' && s !== 'legacy') return true;
        changes.push({ action: 'remove', target: st.file, what: `hooks.PostToolUse: ${ours(g)}` });
        return false;
      });
      if (keep.length !== list.length) { hk.PostToolUse = keep; dropped = true; }
    }
    if (changes.slice(before).some((c) => c.action !== 'left alone')) {
      st.data.hooks = hk;
      if (Object.keys(perms).length > 0) st.data.permissions = perms;
      if (dropped) { prune(st.data, 'hooks', 'PostToolUse'); prune(st.data, 'permissions', 'deny'); }
      if (st.exists) kept.push({ file: st.file, index: before + changes.slice(before).findIndex((c) => c.action !== 'left alone') });
      writes.push(() => saveJsonFile(st));
    }
  }

  // 4. The note in the user CLAUDE.md.
  if (!o.skip.includes('note')) {
    const file = claudePaths().claudeMd;
    refuseLink(file);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const cur = blockOf(text);
    if (cur === null) {
      if (fs.existsSync(file)) kept.push({ file, index: changes.length });
      changes.push({ action: 'add', target: file, what: 'the EKB section' });
      writes.push(() => writeAtomic(file, withBlock(text, NOTE)));
    } else if (PREVIOUS_NOTES.includes(cur)) {
      kept.push({ file, index: changes.length });
      changes.push({ action: 'replace', target: file, what: 'the EKB section' });
      writes.push(() => writeAtomic(file, withBlock(text, NOTE)));
    } else if (cur !== NOTE) changes.push({ action: 'left alone', target: file, what: 'the EKB section holds other text' });
  }

  // 5. The skills (plan ruling 3).
  if (!o.skip.includes('skill')) for (const name of SKILLS) {
    const { source, file } = skillPaths(io.packageRoot, name);
    if (!fs.existsSync(source)) throw new EkbError('VALIDATION', `the package holds no skill file: ${source}`, 'reinstall the package, then run setup again');
    let state;
    try { state = skillState(io.packageRoot, name); } catch (e) {
      // Final review M7: a linked skills folder (a dotfiles setup) has an escape; name it.
      if (e instanceof EkbError && e.message.endsWith('is a link; EKB will not write through it')) {
        throw new EkbError(e.code, e.message, 'move the link away, or run ekb setup --skip skill');
      }
      throw e;
    }
    const what = `the /${name} skill`;
    if (state === 'foreign') changes.push({ action: 'left alone', target: file, what: 'a skill EKB did not write; move it away, then run setup again' });
    else if (state !== 'current') {
      if (state === 'stale') kept.push({ file, index: changes.length });
      changes.push({ action: state === 'stale' ? 'replace' : 'add', target: file, what });
      writes.push(() => writeAtomic(file, fs.readFileSync(source, 'utf8')));
    }
  }
  // Owner 2026-12-14: a handover skill of the user's own is never replaced; it gets a section pointing to /ekb-handover.
  if (!o.skip.includes('skill')) for (const file of handoverSkills()) {
    const text = fs.readFileSync(file, 'utf8');
    const cur = blockOf(text);
    if (cur === null) {
      kept.push({ file, index: changes.length });
      changes.push({ action: 'add', target: file, what: 'a section pointing to /ekb-handover' });
      writes.push(() => writeAtomic(file, withBlock(text, HANDOVER_POINTER)));
    } else if (cur !== HANDOVER_POINTER) changes.push({ action: 'left alone', target: file, what: 'the EKB section holds other text' });
  }

  // 6. The user-scope MCP server, last: the files are written even when claude is missing.
  if (!o.skip.includes('mcp')) {
    const state = userMcp();
    if (state === 'foreign') changes.push({ action: 'left alone', target: 'claude', what: 'another ekb server is registered at user scope' });
    if (state === 'absent') {
      changes.push({ action: 'run', target: 'claude', what: MCP_ADD.join(' ') });
      writes.push(() => {
        const r = io.exec('claude', MCP_ADD);
        // Ruling 6: .claude.json may live elsewhere; claude's own "already exists" means registered.
        if (r.status !== 0 && !/already exists/i.test(r.stdout + r.stderr)) {
          throw new EkbError('VALIDATION', `claude mcp add failed: ${(r.stderr || r.stdout).trim() || `status ${r.status}`}`, MCP_HINT);
        }
      });
    }
  }

  // ponytail: no pruning; a few kilobytes per setup run that changes something
  if (kept.length > 0) {
    const dir = claudeBackupDir(at);
    const names = kept.map((k) => path.basename(k.file)).join(', ');
    changes.splice(Math.min(...kept.map((k) => k.index)), 0, { action: 'create', target: dir, what: `a copy of ${names} as they were` });
    writes.unshift(() => { for (const k of kept) keepCopy(k.file, dir); });
  }

  return { changes, warnings, apply: () => { for (const w of writes) w(); } };
}

/**
 * Replaces the first legacy group in place and removes later ones, or every one when a current group exists (final
 * review M2: never two EKB groups); appends ours when there is no current or changed one; reports a changed one.
 */
function planHooks(ev: HookEvent, list: unknown[], entry: string, hk: Record<string, any>, file: string, changes: Change[]): void {
  const ours = hooks(entry)[ev];
  const what = `hooks.${ev}: ${ours.hooks[0]!.command}`;
  const next: unknown[] = [...list];
  let have = false;
  let placed = list.some((g) => ownHook(ev, g, entry) === 'current');
  list.forEach((g, i) => {
    const s = ownHook(ev, g, entry);
    if (s === 'legacy' && placed) {
      next[i] = undefined;
      changes.push({ action: 'remove', target: file, what: `hooks.${ev}: ${JSON.stringify(g)}` });
    } else if (s === 'legacy') {
      next[i] = ours;
      placed = true;
      changes.push({ action: 'replace', target: file, what });
    } else if (s === 'changed') {
      changes.push({ action: 'left alone', target: file, what: `hooks.${ev}: a group changed by hand: ${JSON.stringify(g)}` });
    }
    if (s !== null) have = true;
  });
  if (!have) {
    next.push(ours);
    changes.push({ action: 'add', target: file, what });
  }
  hk[ev] = next.filter((g) => g !== undefined);
}

/** The command of a group's first hook, for a change line. */
const ours = (g: unknown): string => (isObject(g) && Array.isArray(g.hooks) && isObject(g.hooks[0]) ? String(g.hooks[0].command) : JSON.stringify(g));
