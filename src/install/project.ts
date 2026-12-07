import fs from 'node:fs';
import path from 'node:path';
import { EkbError } from '../repo/errors.ts';
import { isLegacyMcp } from './claude.ts';
import { arrayAt, blockOf, type Change, objectAt, type Plan, prune, readJsonFile, refuseLink, saveJsonFile, withBlock,
  writeAtomic } from './files.ts';

const ALLOW = 'mcp__ekb__ekb_review';

/** Owner decision: the project's CLAUDE.md section that uninstall --project writes; init takes it out again. */
export const VAULT_HEADING = '## Project knowledge (exported from EKB)';
export function vaultPointer(rel: string): string {
  return `${VAULT_HEADING}\nThis project's lessons, decisions, risks and issues are in ${rel}. Start at ${rel}/00-START-HERE.md, `
    + 'and read the _index.md for the area before changing it.';
}

/**
 * Ruling 10: a project's Claude files. The user-scope server serves every folder, so .mcp.json loses the Phase 3 ekb
 * entry (any other ekb entry is refused: it would shadow the installed server), settings allow ekb_review and no longer
 * enable the server. Both files are parsed here, so a bad one or a link stops the caller before anything is created.
 */
export function planProjectIntegration(root: string): Plan {
  const mcpFile = path.join(root, '.mcp.json');
  const dir = path.join(root, '.claude');
  const setFile = path.join(dir, 'settings.json');
  for (const p of [mcpFile, dir, setFile]) refuseLink(p);
  const mcp = readJsonFile(mcpFile);
  const set = readJsonFile(setFile);
  const changes: Change[] = [];
  const mcpBefore = JSON.stringify(mcp.data);
  const setBefore = JSON.stringify(set.data);

  const servers = objectAt(mcp.data, 'mcpServers', mcpFile);
  if (servers.ekb !== undefined) {
    if (!isLegacyMcp(servers.ekb)) {
      throw new EkbError('VALIDATION', `${mcpFile} has an ekb server that EKB did not write: it would shadow the installed server`,
        'Remove or fix the ekb entry in .mcp.json, then run init again.');
    }
    delete servers.ekb;
    prune(mcp.data, 'mcpServers');
    changes.push({ action: 'remove', target: mcpFile, what: 'the ekb server entry (the user-scope server replaces it)' });
  }

  const permissions = objectAt(set.data, 'permissions', setFile);
  const allow = arrayAt(permissions, 'allow', setFile);
  if (!allow.includes(ALLOW)) {
    set.data.permissions = { ...permissions, allow: [...allow, ALLOW] };
    changes.push({ action: 'add', target: setFile, what: `${ALLOW} to permissions.allow` });
  }
  const enabled = arrayAt(set.data, 'enabledMcpjsonServers', setFile);
  if (enabled.includes('ekb')) {
    set.data.enabledMcpjsonServers = enabled.filter((s) => s !== 'ekb');
    prune(set.data, 'enabledMcpjsonServers');
    changes.push({ action: 'remove', target: setFile, what: 'ekb from enabledMcpjsonServers' });
  }

  // One brain at a time: the vault pointer uninstall --project left goes; any other EKB section stays.
  // A linked CLAUDE.md (CLAUDE.md -> AGENTS.md) is never read or written: uninstall never puts the pointer through one.
  const mdFile = path.join(root, 'CLAUDE.md');
  const mdStat = fs.lstatSync(mdFile, { throwIfNoEntry: false });
  const md = mdStat?.isFile() ? fs.readFileSync(mdFile, 'utf8') : '';
  const mdRest = blockOf(md)?.startsWith(`${VAULT_HEADING}\n`) ? withBlock(md, null) : md;
  if (mdRest !== md) changes.push({ action: 'remove', target: mdFile, what: 'the EKB section that points at the vault' });

  return {
    changes,
    warnings: [],
    apply() {
      if (mdRest !== md) {
        if (mdRest === '') fs.rmSync(mdFile);
        else writeAtomic(mdFile, mdRest);
      }
      // Only a file that changed is rewritten: a compact one stays compact.
      if (JSON.stringify(mcp.data) !== mcpBefore) saveJsonFile(mcp);
      if (JSON.stringify(set.data) !== setBefore || !set.exists) {
        fs.mkdirSync(dir, { recursive: true });
        saveJsonFile(set);
      }
    },
  };
}

/**
 * Spec 9.1: the reverse of init for a project's Claude files. .mcp.json loses a Phase 3 ekb server (any other is left
 * alone), settings lose the ekb_review allow rule and ekb in enabledMcpjsonServers, .gitignore loses its .ekb/ line.
 * Emptied containers are pruned; a file left empty is deleted, and so is a .claude folder left empty.
 */
export function planProjectRemoval(root: string): Plan {
  const mcpFile = path.join(root, '.mcp.json');
  const dir = path.join(root, '.claude');
  const setFile = path.join(dir, 'settings.json');
  const giFile = path.join(root, '.gitignore');
  for (const p of [mcpFile, dir, setFile, giFile]) refuseLink(p);
  const mcp = readJsonFile(mcpFile);
  const set = readJsonFile(setFile);
  const changes: Change[] = [];
  const writes: (() => void)[] = [];

  const servers = objectAt(mcp.data, 'mcpServers', mcpFile);
  if (servers.ekb !== undefined) {
    if (isLegacyMcp(servers.ekb)) {
      delete servers.ekb;
      prune(mcp.data, 'mcpServers');
      changes.push({ action: 'remove', target: mcpFile, what: 'the ekb server entry' });
      writes.push(() => saveJsonFile(mcp));
    } else changes.push({ action: 'left alone', target: mcpFile, what: 'an ekb server EKB did not write' });
  }

  const permissions = objectAt(set.data, 'permissions', setFile);
  const allow = arrayAt(permissions, 'allow', setFile);
  const enabled = arrayAt(set.data, 'enabledMcpjsonServers', setFile);
  if (allow.includes(ALLOW)) {
    permissions.allow = allow.filter((s) => s !== ALLOW);
    prune(set.data, 'permissions', 'allow');
    changes.push({ action: 'remove', target: setFile, what: `${ALLOW} from permissions.allow` });
  }
  if (enabled.includes('ekb')) {
    set.data.enabledMcpjsonServers = enabled.filter((s) => s !== 'ekb');
    prune(set.data, 'enabledMcpjsonServers');
    changes.push({ action: 'remove', target: setFile, what: 'ekb from enabledMcpjsonServers' });
  }
  if (allow.includes(ALLOW) || enabled.includes('ekb')) {
    writes.push(() => {
      saveJsonFile(set);
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    });
  }

  const gi = fs.existsSync(giFile) ? fs.readFileSync(giFile, 'utf8') : '';
  const rest = gi.replace(/^\.ekb\/(\r?\n|$)/gm, '');
  if (rest !== gi) {
    changes.push({ action: 'remove', target: giFile, what: 'the line .ekb/' });
    writes.push(() => { if (rest === '') fs.rmSync(giFile); else writeAtomic(giFile, rest); });
  }

  return { changes, warnings: [], apply: () => { for (const w of writes) w(); } };
}
