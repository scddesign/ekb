// Owner guard. Blocks a shell command that plainly runs the EKB CLI with an owner subcommand: review, setup,
// uninstall, restore --replace-live. Pure: no project, no database.
import path from 'node:path';

export type Word = { text: string; quoted: boolean; unresolved: boolean };
/** bash: `\` escapes outside single quotes. ps: `\` is literal and a backtick escapes. */
export type Mode = 'bash' | 'ps';

const UNRESOLVED = '$`(){}*?[%';
const SEPARATORS = ';&|\n\r';
const SPACE = ' \t';
// PowerShell also splits words at Unicode space, line and paragraph separators, form feed, vertical tab and next line.
const PS_SPACE = /[\p{Zs}\p{Zl}\p{Zp}\v\f\u0085]/u;
const isSpace = (c: string, mode: Mode) => SPACE.includes(c) || (mode === 'ps' && PS_SPACE.test(c));

/**
 * Rule 1. Splits a command into segments at unquoted `;`, `&`, `|`, newline and a standalone `{` or `}` (T7c),
 * and each segment into words at unquoted whitespace (and, in PowerShell, `,`: an array argument). Quotes are
 * removed. The body of a heredoc whose delimiter is quoted is data (T7d). An unquoted `#` that starts a word is a
 * comment to the end of the line in both shells. A PowerShell splat (`@args`) cannot be read. Task 8's ship matcher
 * reuses this.
 */
export function segments(command: string, mode: Mode = 'bash', comments = true): Word[][] {
  const out: Word[][] = [[]];
  let w: Word | null = null;
  let heredocs: { delim: string; strip: boolean }[] = [];
  const word = (): Word => (w ??= { text: '', quoted: false, unresolved: false });
  const add = (s: string, unresolved = false) => { const x = word(); x.text += s; if (unresolved) x.unresolved = true; };
  const end = () => { if (w) out.at(-1)!.push(w); w = null; };
  const cut = () => { end(); if (out.at(-1)!.length) out.push([]); };
  const s = command;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const next = s[i + 1] ?? '';
    if (c === '\n' && heredocs.length) {
      cut();
      i = skipHeredocs(s, i + 1, heredocs) - 1;
      heredocs = [];
    } else if (SEPARATORS.includes(c)) cut();
    else if (isSpace(c, mode) || (mode === 'ps' && c === ',')) end();
    else if (c === '#' && comments && !w && (i === 0 || '\n;&|('.includes(s[i - 1]!) || isSpace(s[i - 1]!, mode))) {
      const nl = s.indexOf('\n', i);
      i = (nl < 0 ? s.length : nl) - 1;
    }
    else if ((c === '{' || c === '}') && !w && (next === '' || isSpace(next, mode) || SEPARATORS.includes(next))) cut();
    else if (c === '<' && next === '<' && s[i + 2] !== '<') {
      end();
      const h = heredocDelimiter(s, i + 2);
      if (h.quoted) heredocs.push({ delim: h.delim, strip: h.strip });
      i = h.end - 1;
    } else if (mode === 'ps' && c === '@' && (next === "'" || next === '"') && /[\r\n]/.test(s[i + 2] ?? '')) {
      // A PowerShell here-string runs to a line that starts with the closing quote and @.
      const close = s.indexOf(`\n${next}@`, i + 2);
      const body = s.slice(i + 2, close < 0 ? s.length : close);
      add(body, next === '"' && /[$`]/.test(body));
      word().quoted = true;
      i = close < 0 ? s.length : close + 2;
    } else if (mode === 'ps' && c === '@' && !w && /[a-z_]/i.test(next)) add(c, true);
    else if (c === "'") {
      const close = s.indexOf("'", i + 1);
      add(s.slice(i + 1, close < 0 ? s.length : close));
      word().quoted = true;
      i = close < 0 ? s.length : close;
    } else if (c === '"') {
      word().quoted = true;
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        const escape = mode === 'bash' ? '\\' : '`';
        if (s[j] === escape && j + 1 < s.length) { add(s[j]! + s[j + 1]!, s[j] === '`'); j++; } else add(s[j]!, s[j] === '$' || s[j] === '`');
      }
      i = j;
    } else if (c === '\\' && mode === 'bash' && next !== '') {
      // An escaped space or backslash is that character; an escaped newline continues the line; other escapes keep
      // the backslash (a Windows path).
      if (next !== '\n') add(SPACE.includes(next) || next === '\\' ? next : c + next);
      i++;
    } else if (c === '`' && mode === 'ps' && next !== '') {
      if (next !== '\n') add(c + next, true);
      i++;
    } else add(c, UNRESOLVED.includes(c));
  }
  cut();
  out.pop();
  return out;
}

/** Reads `[-]WORD` after `<<`; any quote in WORD makes the body literal. */
function heredocDelimiter(s: string, i: number): { delim: string; quoted: boolean; strip: boolean; end: number } {
  const strip = s[i] === '-';
  if (strip) i++;
  while (SPACE.includes(s[i] ?? 'x')) i++;
  let delim = '';
  let quoted = false;
  for (; i < s.length && !(SPACE + SEPARATORS + '<>()').includes(s[i]!); i++) {
    const c = s[i]!;
    if (c === "'" || c === '"') {
      const close = s.indexOf(c, i + 1);
      delim += s.slice(i + 1, close < 0 ? s.length : close);
      quoted = true;
      i = close < 0 ? s.length : close;
    } else if (c === '\\') { quoted = true; delim += s[++i] ?? ''; } else delim += c;
  }
  return { delim, quoted, strip, end: i };
}

/** Returns the index just past the last heredoc body that starts at `i`. */
function skipHeredocs(s: string, i: number, docs: { delim: string; strip: boolean }[]): number {
  for (const d of docs) {
    while (i < s.length) {
      const nl = s.indexOf('\n', i);
      const line = s.slice(i, nl < 0 ? s.length : nl).replace(/\r$/, '');
      i = nl < 0 ? s.length : nl + 1;
      if ((d.strip ? line.replace(/^\t+/, '') : line) === d.delim) break;
    }
  }
  return i;
}

// Owner decision 2026-12-08 (docs/superpowers/specs/2026-12-08-owner-guard-plain-calls-design.md): the guard blocks a
// plain call of the CLI with an owner subcommand, and never blocks a command for being hard to read. Owner review is
// decided by the channel alone, so the guard is a guardrail, not a security boundary: `node -e` or a direct SQLite write
// never names the CLI. Building the name or subcommand from variables, globs or escapes is not modelled.
const OWNER = new Set(['review', 'setup', 'uninstall']);
// A whitespace string argument of these runs as a command (Start-Process re-joins its -ArgumentList).
const RUNNERS = new Set(['bash', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh', 'wsl', 'eval', 'iex', 'invoke-expression',
  'start-process', 'saps']);
const FEEDERS = new Set(['xargs', 'parallel']);
const SKIP = new Set(['--json', '--']);
// git subcommands whose value-taking options the ship warning skips.
export const GIT_VALUE_OPTIONS = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);
const MAX_LENGTH = 20_000;
const MAX_DEPTH = 8;
export const TOO_LONG = `the command is too long for the guard to check (over ${MAX_LENGTH} characters)`;

/** The word lowercased, `\` read as `/`, with substitution and operator characters trimmed from its ends. */
const bare = (w: Word) => w.text.toLowerCase().replace(/\\/g, '/').replace(/^[a-z_][a-z0-9_]*=/, '')
  .replace(/^[$@&!(){}<`]+|[(){};`]+$/g, '');
const named = (w: Word, set: Set<string>) => set.has(path.posix.basename(bare(w)).replace(/\.exe$/, ''));

/** The ekb program by any path and extension, or the CLI entry point (`main.ts` in src/cli, any `cli/main`). */
function isCli(w: Word): boolean {
  const t = bare(w);
  return /^ekb(\.(cmd|exe|ps1|js|mjs|cjs))?$/.test(path.posix.basename(t)) || /^(\.\/)?main\.[jt]s$/.test(t)
    || /(^|\/)cli\/main(\.[jt]s)?$/.test(path.posix.normalize(t));
}

/** Why the CLI word at k runs an owner command, or null. */
function ownerCall(seg: Word[], k: number, fed: boolean): string | null {
  // run.ts: --help or --version before `--` only prints; the word after --cwd is its value, never a flag.
  for (let j = k + 1; j < seg.length; j++) {
    const t = seg[j]!.text.toLowerCase();
    if (t === '--') break;
    if (t === '--cwd') j++;
    else if (t === '--help' || t === '--version') return null;
  }
  let i = k + 1;
  for (;;) {
    const t = seg[i]?.text.toLowerCase();
    if (t === undefined) break;
    if (SKIP.has(t) || t.startsWith('--cwd=')) i++;
    else if (t === '--cwd') i += 2;
    // An attached redirection (`2>/dev/null`) is not the subcommand.
    else if (!seg[i]!.quoted && /^\d*(>>?|<)[^<>&|]+$/.test(t)) i++;
    else break;
  }
  const sub = seg[i]?.text.toLowerCase();
  // parallel takes its arguments after ::: or ::::.
  if (sub === undefined || (fed && sub.startsWith(':::'))) return fed ? 'xargs or parallel supplies the subcommand' : null;
  if (OWNER.has(sub)) return `ekb ${sub} is an owner command`;
  if (sub === 'restore' && seg.slice(i).some((w) => w.text.toLowerCase().startsWith('--replace-live'))) {
    return 'ekb restore --replace-live is an owner command';
  }
  return null;
}

function check(text: string, mode: Mode, depth: number): string | null {
  if (depth > MAX_DEPTH) return 'the command nests shell strings too deeply to read';
  // A comment the guard drops may be text the shell runs (`<# x #> ; ...`, a bare \r before #), so read both ways.
  const reads = text.includes('#') ? [...segments(text, mode, true), ...segments(text, mode, false)] : segments(text, mode);
  for (const seg of reads) {
    const runner = seg.findIndex((w) => named(w, RUNNERS));
    let fed = false;
    for (let k = 0; k < seg.length; k++) {
      const w = seg[k]!;
      // A shell's string argument, and a substitution inside double quotes, run as commands.
      if ((runner >= 0 && k > runner && /\s/.test(w.text)) || (w.quoted && w.unresolved && /\$\(|`/.test(w.text))) {
        for (const m of ['bash', 'ps'] as const) {
          const r = check(w.text, m, depth + 1);
          if (r) return r;
        }
      }
      if (isCli(w)) {
        const r = ownerCall(seg, k, fed);
        if (r) return r;
      }
      fed ||= named(w, FEEDERS);
    }
  }
  return null;
}

/** null allows the command; a string is the reason it is blocked. `mode` is the shell that runs it (the Bash or
 * PowerShell tool); without one the command is read both ways and blocked if either reading runs an owner command. */
export function guardReason(command: string, _cwd: string, mode?: Mode): string | null {
  if (command.length > MAX_LENGTH) return TOO_LONG;
  for (const m of mode ? [mode] : (['bash', 'ps'] as const)) {
    const r = check(command, m, 0);
    if (r) return r;
  }
  return null;
}
