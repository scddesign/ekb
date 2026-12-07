import fs from 'node:fs';
import path from 'node:path';
import { EkbError } from '../repo/errors.ts';
import { claudeDir } from './strict.ts';

/** One line of a plan. `left alone` is a report: apply skips it. */
export type Change = { action: 'create' | 'add' | 'replace' | 'remove' | 'run' | 'left alone'; target: string; what: string };
/** Building a plan reads and validates and writes nothing; apply writes a file only when its content changes. */
export type Plan = { changes: Change[]; warnings: string[]; apply(): void | Promise<void> };

/** U+FEFF, spelled out so the source holds no invisible character. */
const BOM = String.fromCharCode(0xfeff);
const AGAIN = 'Fix or remove it, then run the command again.';

export const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Never write through a link: it could point anywhere. */
export function refuseLink(p: string): void {
  if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new EkbError('VALIDATION', `${p} is a link; EKB will not write through it`, 'Replace it with a real file or folder.');
  }
}

export type JsonFile = { file: string; exists: boolean; text: string; data: Record<string, any> };

/** A JSON object file, or {} when absent; a link, unreadable JSON or a non-object is refused, never overwritten. */
export function readJsonFile(file: string): JsonFile {
  refuseLink(file);
  if (!fs.existsSync(file)) return { file, exists: false, text: '', data: {} };
  const text = fs.readFileSync(file, 'utf8');
  let v: unknown;
  try { v = JSON.parse(text.startsWith(BOM) ? text.slice(1) : text); } catch { v = null; }
  if (!isObject(v)) throw new EkbError('VALIDATION', `${file} is not a JSON object`, AGAIN);
  return { file, exists: true, text, data: v };
}

/** The object at obj[key], or {} when absent; any other value is refused, never overwritten (M3). */
export function objectAt(obj: Record<string, any>, key: string, file: string): Record<string, any> {
  const v = obj[key];
  if (v === undefined) return {};
  if (isObject(v)) return v;
  throw new EkbError('VALIDATION', `${key} in ${file} is not a JSON object`, AGAIN);
}

/** The array at obj[key], or [] when absent; any other value is refused. */
export function arrayAt(obj: Record<string, any>, key: string, file: string): unknown[] {
  const v = obj[key];
  if (v === undefined) return [];
  if (Array.isArray(v)) return v;
  throw new EkbError('VALIDATION', `${key} in ${file} is not a JSON array`, AGAIN);
}

/**
 * Writes f.data in f.text's own indent, line ending, BOM and final newline (ruling 23; a new file: two spaces, LF,
 * a final newline), through a temporary file beside it. {} deletes the file. Unchanged content is not written.
 */
export function saveJsonFile(f: JsonFile): void {
  if (Object.keys(f.data).length === 0) {
    if (f.exists) fs.rmSync(f.file, { force: true });
    return;
  }
  const t = f.text;
  const eol = t.includes('\r\n') ? '\r\n' : '\n';
  const indent = /\n([ \t]+)\S/.exec(t)?.[1] ?? 2;
  const final = !f.exists || /\n$/.test(t) ? eol : '';
  const out = (t.startsWith(BOM) ? BOM : '') + JSON.stringify(f.data, null, indent).replaceAll('\n', eol) + final;
  if (f.exists && out === t) return;
  writeAtomic(f.file, out);
}

export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * Copies file into dir at its path inside the Claude folder (settings.json, CLAUDE.md, skills/<name>/SKILL.md), so two
 * skills' SKILL.md never overwrite each other; a file outside it keeps its base name. An absent file is a no-op.
 */
export function keepCopy(file: string, dir: string): void {
  if (!fs.existsSync(file)) return;
  const rel = path.relative(claudeDir(), file);
  const dest = path.join(dir, rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(file) : rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
}

/** Deletes obj[k1]...[kn] when it is an empty array or object, then each parent it leaves empty. */
export function prune(obj: Record<string, any>, ...keys: string[]): void {
  const chain = [obj];
  for (const k of keys.slice(0, -1)) {
    const v = chain.at(-1)![k];
    if (v === null || typeof v !== 'object') return;
    chain.push(v);
  }
  for (let i = keys.length - 1; i >= 0; i--) {
    const v = chain[i]![keys[i]!];
    if (v === null || typeof v !== 'object' || Object.keys(v).length > 0) return;
    delete chain[i]![keys[i]!];
  }
}

export const BEGIN = '<!-- ekb:begin -->';
export const END = '<!-- ekb:end -->';
const SECTION = /(\r?\n)?<!-- ekb:begin -->\r?\n([\s\S]*?)\r?\n<!-- ekb:end -->(\r?\n)?/;

/** The text between BEGIN and END (LF line endings), or null when there is no section. */
export function blockOf(text: string): string | null {
  return SECTION.exec(text)?.[2]!.replaceAll('\r\n', '\n') ?? null;
}

/**
 * Replaces the delimited section; without one, appends `\nBEGIN\n<body>\nEND\n` to text that is not empty (a blank line
 * when the text ends in a newline). null removes the section and that one newline, so the text comes back byte for
 * byte, with its final newline or without one.
 */
export function withBlock(text: string, body: string | null): string {
  const m = SECTION.exec(text);
  if (body === null) return m ? text.slice(0, m.index) + text.slice(m.index + m[0].length) : text;
  const section = `${BEGIN}\n${body}\n${END}\n`;
  if (m) return text.slice(0, m.index) + (m[1] ?? '') + section + text.slice(m.index + m[0].length);
  return text === '' ? section : `${text}\n${section}`;
}
