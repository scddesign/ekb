import fs from 'node:fs';
import path from 'node:path';
import type { Io } from '../cli/io.ts';
import { backupName, onlineBackup, stamp, verifyBackup } from '../db/backup.ts';
import { globalDbPath, normPath, profileDir } from '../db/paths.ts';
import { findProject, findRetired, RETIRED } from '../project/discover.ts';
import { forgetProject, knownProjects } from '../project/known.ts';
import { writeAudit } from '../repo/audit.ts';
import { EkbError } from '../repo/errors.ts';
import { requireProject, withContext } from '../services/context.ts';
import { exportVault } from '../services/export.ts';
import { claudeBackupDir, claudePaths, DENY, RETIRED_DENY, entryPoint, HOOK_EVENTS, MCP_REMOVE, NOTE, ownHook, PREVIOUS_NOTES, SKILLS, skillPaths, skillState, userMcp, handoverSkills, HANDOVER_POINTER } from './claude.ts';
import { arrayAt, blockOf, type Change, isObject, keepCopy, objectAt, type Plan, prune, readJsonFile, refuseLink, saveJsonFile, withBlock,
  writeAtomic } from './files.ts';
import { planProjectRemoval, vaultPointer } from './project.ts';

type Step = () => void | Promise<void>;

/** Ruling 13: outside everything --delete-data removes. */
export const finalBackupDir = (): string => path.join(path.dirname(profileDir()), 'ekb-final-backups');

/** A verified backup of dbPath into finalBackupDir(); anything short of that is BACKUP_FAILED, before anything is removed. */
async function finalBackup(dbPath: string, id: string, at: Date): Promise<void> {
  let problem: string;
  try {
    const v = verifyBackup((await onlineBackup(dbPath, finalBackupDir(), id, at)).file);
    if (v.ok && (id === 'global' || v.meta?.project_id === id)) return;
    problem = v.problems.join('; ') || `it holds project ${v.meta?.project_id ?? 'none'}, not ${id}`;
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }
  throw new EkbError('BACKUP_FAILED', `the final backup of ${dbPath} failed verification or could not be written: ${problem}`,
    `nothing was removed; check ${finalBackupDir()} and run the command again`);
}

const putBack = (moved: [string, string][]): void => { for (const [from, to] of moved.reverse()) fs.renameSync(to, from); };

/**
 * The order of every uninstall (review fix): `first` (vault, final backup); then the data is renamed aside, which is
 * where a database held open shows on Windows (BUSY, with what was renamed put back); then `then` (the Claude files);
 * a failure there puts the data back too. Only then is the renamed data deleted and `last` run.
 */
function ordered(first: Step[], aside: string[], then: Step[], at: Date, last: () => void = () => {}): () => Promise<void> {
  return async () => {
    for (const s of first) await s();
    const moved: [string, string][] = [];
    for (const p of aside.filter((x) => fs.existsSync(x))) {
      const to = `${p}.removing-${stamp(at)}`;
      try {
        fs.renameSync(p, to);
        moved.push([p, to]);
      } catch (e) {
        putBack(moved);
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw e;
        throw new EkbError('BUSY', `${p} is in use (${code}); nothing was removed`,
          'close the Claude Code sessions using it, then run the command again');
      }
    }
    try {
      for (const s of then) await s();
    } catch (e) {
      putBack(moved);
      throw e;
    }
    for (const [, to] of moved) fs.rmSync(to, { recursive: true, force: true });
    last();
  };
}

/**
 * What --delete-data removes from the profile folder: global.db and its companions, the config, the project list, the
 * profile-database folders and leftovers of an interrupted removal. Backups and replaced databases are EKB's too, but
 * they are kept (data-safety ruling): after the removal they may be the only copies.
 */
const OWN = /^(global\.db(-wal|-shm|\.restoring)?|(config|projects|update)\.json(\.\d+\.tmp)?|projects|.+\.removing-\d{8}T\d{9}Z)$/;
const KEPT = /^(backups|global\.db\.replaced-.+)$/;
const KEEP_NOTE = 'kept: a backup or a replaced database; delete it by hand once you no longer need it';

/** ekb uninstall for this computer (spec 9.1): every read and refusal happens here; apply makes the changes in order. */
export function planUninstall(o: { deleteData: boolean }, io: Pick<Io, 'exec' | 'packageRoot'>): Plan {
  const changes: Change[] = [];
  const first: Step[] = [];
  const aside: string[] = [];
  const steps: Step[] = [];
  const at = new Date();
  let last: (() => void) | undefined;
  const entry = entryPoint(io.packageRoot);

  // Hooks and deny rules in the user settings: only groups ownHook calls ours, only the DENY rules.
  const st = readJsonFile(claudePaths().settings);
  const hk = objectAt(st.data, 'hooks', st.file);
  const perms = objectAt(st.data, 'permissions', st.file);
  const deny = arrayAt(perms, 'deny', st.file);
  let edited = false;
  for (const ev of HOOK_EVENTS) {
    const list = arrayAt(hk, ev, `hooks in ${st.file}`);
    const keep = list.filter((g) => {
      const s = ownHook(ev, g, entry);
      const cmd = isObject(g) && Array.isArray(g.hooks) && isObject(g.hooks[0]) ? String(g.hooks[0].command) : JSON.stringify(g);
      if (s === 'changed') changes.push({ action: 'left alone', target: st.file, what: `hooks.${ev}: a group changed by hand: ${JSON.stringify(g)}` });
      if (s !== 'current' && s !== 'legacy') return true;
      changes.push({ action: 'remove', target: st.file, what: `hooks.${ev}: ${cmd}` });
      return false;
    });
    if (keep.length !== list.length) {
      hk[ev] = keep;
      prune(st.data, 'hooks', ev);
      edited = true;
    }
  }
  const ours = deny.filter((r) => DENY.includes(r as string) || RETIRED_DENY.includes(r as string));
  if (ours.length > 0) {
    perms.deny = deny.filter((r) => !DENY.includes(r as string) && !RETIRED_DENY.includes(r as string));
    prune(st.data, 'permissions', 'deny');
    changes.push({ action: 'remove', target: st.file, what: `permissions.deny: ${ours.length} rules` });
    edited = true;
  }
  if (edited) steps.push(() => saveJsonFile(st));

  // The note in the user CLAUDE.md, when it is exactly ours; a file left empty is deleted.
  // Final review I4: a linked CLAUDE.md (dotfiles) is reported and left alone, as on the project path.
  const md = claudePaths().claudeMd;
  const mdStat = fs.lstatSync(md, { throwIfNoEntry: false });
  if (mdStat !== undefined && !mdStat.isFile()) {
    changes.push({ action: 'left alone', target: md, what: `${mdStat.isSymbolicLink() ? 'a link' : 'not a file'}: the EKB section is not read or changed` });
  } else if (mdStat !== undefined) {
    const text = fs.readFileSync(md, 'utf8');
    const cur = blockOf(text);
    if (cur !== null && (cur === NOTE || PREVIOUS_NOTES.includes(cur))) {
      const rest = withBlock(text, null);
      changes.push({ action: 'remove', target: md, what: 'the EKB section' });
      steps.push(() => { if (rest === '') fs.rmSync(md); else writeAtomic(md, rest); });
    } else if (cur !== null) changes.push({ action: 'left alone', target: md, what: 'the EKB section holds other text' });
  }

  // The skills (plan ruling 4): ours is removed, a stale one is copied first, a foreign one stays.
  for (const name of SKILLS) {
  const { file: skill, dir: skillDir } = skillPaths(io.packageRoot, name);
  // A link, or a folder that is a regular file, is not EKB's: reported, and the rest of the uninstall goes on.
  const odd = [claudePaths().skills, skillDir, skill].find((p, i) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    return st !== undefined && (st.isSymbolicLink() || (i < 2 && !st.isDirectory()));
  });
  const skillIs = odd === undefined ? skillState(io.packageRoot, name) : 'absent';
  if (odd !== undefined) changes.push({ action: 'left alone', target: odd, what: 'a skill folder EKB did not write (a link or not a folder)' });
  else if (skillIs === 'foreign') changes.push({ action: 'left alone', target: skill, what: 'a skill EKB did not write' });
  else if (skillIs !== 'absent') {
    const stale = skillIs === 'stale';
    const kept = claudeBackupDir(at);
    changes.push({ action: 'remove', target: skill,
      what: stale ? `the /${name} skill, not this version's; a copy is kept in ${kept}` : `the /${name} skill` });
    steps.push(() => {
      if (stale) keepCopy(skill, kept);
      fs.rmSync(skill);
      for (const d of [skillDir, claudePaths().skills]) if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
    });
  }
  }

  // The section setup added to the user's own handover skills, when it is exactly ours.
  for (const file of handoverSkills()) {
    const text = fs.readFileSync(file, 'utf8');
    if (blockOf(text) !== HANDOVER_POINTER) continue;
    changes.push({ action: 'remove', target: file, what: 'the section pointing to /ekb-handover' });
    steps.push(() => writeAtomic(file, withBlock(text, null)));
  }

  // The user-scope MCP server, when it is ours.
  const state = userMcp();
  if (state === 'foreign') changes.push({ action: 'left alone', target: 'claude', what: 'another ekb server is registered at user scope' });
  if (state === 'ours') {
    changes.push({ action: 'run', target: 'claude', what: MCP_REMOVE.join(' ') });
    steps.push(() => {
      const r = io.exec('claude', MCP_REMOVE);
      if (r.status !== 0) {
        throw new EkbError('VALIDATION', `claude mcp remove failed: ${(r.stderr || r.stdout).trim() || `status ${r.status}`}`,
          `run: claude ${MCP_REMOVE.join(' ')}`);
      }
    });
  }

  // Ruling 14: each project is uninstalled where it is, by hand.
  for (const p of knownProjects()) {
    if (fs.existsSync(path.join(p.root, '.ekb', 'project.json'))) {
      changes.push({ action: 'left alone', target: p.root, what: 'run there: ekb uninstall --project' });
    } else if (fs.existsSync(path.join(p.root, '.ekb', RETIRED))) {
      changes.push({ action: 'left alone', target: p.root, what: 'retired, its data kept; to remove it, run there: ekb uninstall --project --delete-data' });
    }
  }

  if (o.deleteData) {
    const home = profileDir();
    const projects = path.join(home, 'projects');
    const held = fs.existsSync(projects) ? fs.readdirSync(projects).filter((id) => fs.existsSync(path.join(projects, id, 'ekb.db'))) : [];
    if (held.length > 0) {
      throw new EkbError('VALIDATION', `project databases are still in ${projects}: ${held.join(', ')}`,
        'run ekb uninstall --project --delete-data in each of those projects first');
    }
    refuseLink(home);
    if (fs.existsSync(globalDbPath())) {
      changes.push({ action: 'run', target: path.join(finalBackupDir(), backupName('global', at)), what: 'a verified final backup of global.db' });
      first.push(() => finalBackup(globalDbPath(), 'global', at));
    } else changes.push({ action: 'left alone', target: globalDbPath(), what: 'no global database: nothing to back up' });
    // Review fix: only EKB's own entries go; anything else in the folder stays, and the folder with it.
    const names = fs.existsSync(home) ? fs.readdirSync(home).sort((a, b) => Number(b === 'global.db') - Number(a === 'global.db')) : [];
    const remove = (p: string) => {
      refuseLink(p);
      aside.push(p);
      changes.push({ action: 'remove', target: p, what: 'EKB data' });
    };
    for (const n of names) {
      const p = path.join(home, n);
      if (n === 'projects' && fs.lstatSync(p).isDirectory()) {
        // A profile project's folder that holds a replaced database is kept; the rest go.
        for (const id of fs.readdirSync(p)) {
          const dir = path.join(p, id);
          const replaced = fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir, { recursive: true }).some((f) => /\.replaced-/.test(String(f)));
          if (replaced) changes.push({ action: 'left alone', target: dir, what: KEEP_NOTE });
          else remove(dir);
        }
      } else if (KEPT.test(n)) changes.push({ action: 'left alone', target: p, what: KEEP_NOTE });
      else if (OWN.test(n)) remove(p);
      else changes.push({ action: 'left alone', target: p, what: 'not written by EKB' });
    }
    // Reading global.db for the backup can leave a -wal and -shm that were not there while planning.
    aside.push(...['-wal', '-shm'].map((s) => globalDbPath() + s).filter((p) => !aside.includes(p)));
    // Decided when the removal gets there: a file that appeared since the plan keeps the folder, without an error.
    if (names.length > 0) changes.push({ action: 'remove', target: home, what: 'the EKB profile folder, if nothing is left in it' });
    last = () => {
      for (const d of [path.join(home, 'projects'), home]) {
        if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
      }
    };
  }

  return {
    changes,
    warnings: ['the ekb package is still installed; remove it last: npm uninstall -g ekb'],
    apply: ordered(first, aside, steps, at, last),
  };
}

/**
 * ekb uninstall --project (spec 9.1, ruling 12): the vault first, then (with deleteData) a verified final backup, then the
 * project's Claude files; then the project is retired, or its data removed. A step that fails stops the rest.
 */
export function planProjectUninstall(cwd: string, o: { to?: string; deleteData: boolean }): Plan {
  const active = findProject(cwd);
  const loc = active ?? findRetired(cwd);
  if (!loc) throw new EkbError('PROJECT_NOT_INITIALIZED', `No EKB project at or above ${cwd}`, 'run ekb init');
  const ekbDir = path.join(loc.root, '.ekb');
  if (!active && !o.deleteData) {
    throw new EkbError('PROJECT_NOT_INITIALIZED', `the project at ${loc.root} is already uninstalled; its data is kept in ${ekbDir}`,
      'run ekb init to use it again, or ekb uninstall --project --delete-data to remove the data');
  }
  refuseLink(ekbDir);
  const id = loc.marker.id;
  const dataDirs = [ekbDir, ...(loc.marker.db === 'profile' ? [path.dirname(loc.dbPath)] : [])];
  const vault = o.to ?? path.join(loc.root, 'docs', 'kb');
  const within = (dir: string) => normPath(vault) === normPath(dir) || normPath(vault).startsWith(`${normPath(dir)}/`);
  if (o.deleteData && active && dataDirs.some(within)) {
    throw new EkbError('VALIDATION', `--to ${vault} is inside ${ekbDir} or the project's data, which --delete-data removes`,
      'choose a folder outside .ekb for the vault');
  }
  const removal = planProjectRemoval(loc.root);
  const at = new Date();
  const changes: Change[] = [];
  const first: Step[] = [];
  const then: Step[] = [];

  if (active) {
    changes.push({ action: 'create', target: vault, what: 'the vault: a note per record, the indexes and _ekb/export.json' });
    first.push(() => withContext(loc.root, 'cli', (ctx) => {
      writeAudit(requireProject(ctx).db, { actor: ctx.actor, channel: ctx.channel, action: 'uninstall', detail: { delete_data: o.deleteData, to: vault } });
      exportVault(ctx, 'project', vault, at);
    }));
  }
  if (o.deleteData) {
    changes.push({ action: 'run', target: path.join(finalBackupDir(), backupName(id, at)), what: 'a verified final backup of the database' });
    first.push(() => finalBackup(loc.dbPath, id, at));
  }
  changes.push(...removal.changes);
  then.push(() => removal.apply());

  // Owner decision: the project's CLAUDE.md points at the vault (one section, replaced on a second uninstall).
  if (active) {
    const md = path.join(loc.root, 'CLAUDE.md');
    const st = fs.lstatSync(md, { throwIfNoEntry: false });
    const text = st?.isFile() ? fs.readFileSync(md, 'utf8') : '';
    const rel = path.relative(loc.root, vault).replaceAll('\\', '/') || '.';
    const cur = blockOf(text);
    if (st !== undefined && !st.isFile()) {
      // Never written through a link (CLAUDE.md -> AGENTS.md): reported, and the uninstall goes on.
      changes.push({ action: 'left alone', target: md, what: `${st.isSymbolicLink() ? 'a link' : 'not a file'}: the pointer to ${rel} is not written` });
    } else if (cur !== vaultPointer(rel)) {
      changes.push({ action: cur === null ? 'add' : 'replace', target: md, what: `the EKB section: the knowledge is in ${rel}` });
      then.push(() => writeAtomic(md, withBlock(text, vaultPointer(rel))));
    }
  }

  if (!o.deleteData) {
    const marker = path.join(ekbDir, 'project.json');
    changes.push({ action: 'create', target: path.join(ekbDir, '.gitignore'), what: '* (the kept database stays out of git)' });
    changes.push({ action: 'replace', target: marker, what: `renamed ${RETIRED}: the project is retired, its data kept` });
    then.push(() => {
      writeAtomic(path.join(ekbDir, '.gitignore'), '*\n');
      fs.renameSync(marker, path.join(ekbDir, RETIRED));
    });
    return { changes, warnings: [], apply: ordered(first, [], then, at) };
  }
  const dirs = dataDirs.filter((d) => fs.existsSync(d));
  for (const d of dirs) {
    refuseLink(d);
    // Final review I5: the preview names what goes that is in no other file (backup.ts keeps these otherwise).
    const files = fs.readdirSync(d, { recursive: true }).map(String);
    const backups = files.filter((f) => /^backups[\\/][^\\/]+\.db$/.test(f)).length;
    const replaced = files.filter((f) => /\.replaced-\d{8}T\d{9}Z$/.test(f)).length;
    const parts = [...(backups ? [`${backups} older backup${backups > 1 ? 's' : ''}`] : []),
      ...(replaced ? [`${replaced} replaced database${replaced > 1 ? 's' : ''}`] : [])];
    changes.push({ action: 'remove', target: d, what: `the project data${parts.length ? `, with ${parts.join(' and ')}` : ''}` });
  }
  return { changes, warnings: [], apply: ordered(first, dirs, then, at, () => forgetProject(id)) };
}
