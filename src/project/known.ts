import fs from 'node:fs';
import path from 'node:path';
import { profileDir } from '../db/paths.ts';
import { isObject, writeAtomic } from '../install/files.ts';
import type { ProjectLocation } from './discover.ts';

const file = () => path.join(profileDir(), 'projects.json');

/** Ruling 14: id to root. A missing or unreadable file is an empty store. */
function read(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (!isObject(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

export function rememberProject(loc: ProjectLocation): void {
  const all = read();
  if (all[loc.marker.id] === loc.root) return;
  writeAtomic(file(), JSON.stringify({ ...all, [loc.marker.id]: loc.root }, null, 2) + '\n');
}

export function forgetProject(id: string): void {
  const { [id]: gone, ...rest } = read();
  if (gone !== undefined) writeAtomic(file(), JSON.stringify(rest, null, 2) + '\n');
}

export function knownProjects(): { id: string; root: string }[] {
  return Object.entries(read()).map(([id, root]) => ({ id, root }));
}
