// Owner guard (design: "an owner guard replaces the Task 12 block-list"). When a shell command names the EKB CLI,
// only a literal allowlist of subcommands passes; review, archive, restore --replace-live and anything unknown are
// blocked, and so is any word after the CLI the guard cannot read. Pure: no project, no database.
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

const CLI_DIR = path.resolve(import.meta.dirname, '../cli');
const MAINS = ['main.ts', 'main.js'].map((f) => slash(path.join(CLI_DIR, f)));
const SHIM = /(^|\/)ekb\.(cmd|exe|ps1)$/;
const SHIMS = ['ekb.cmd', 'ekb.exe', 'ekb.ps1'];
// The extensionless npm shim by path. Not a bare basename: this repository's own folder is named EKB.
const NPM_SHIM = /(^|\/)(node_modules\/\.bin|npm)\/ekb$/;
const FEEDERS = new Set(['xargs', 'parallel']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh', 'wsl', 'eval', 'iex', 'invoke-expression']);
// Rule 2: a whitespace string argument of these runs as a command (Start-Process re-joins its -ArgumentList).
const RUNNERS = new Set([...SHELLS, 'start-process', 'saps']);
const RUNTIMES = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node']);
// Words that run the word after them: an `ekb` program by any path after these is in command position.
const WRAPPERS = new Set([...RUNTIMES, ...FEEDERS, 'env', 'sudo', 'exec', 'command', 'time', 'nohup', 'nice', 'timeout',
  'npx', 'start', 'start-process', 'saps', 'call', '.', '!']);
const CDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
// Commands that take main.ts as a file to read, never to run, so `git add src/cli/main.ts src/cli/run.ts` passes.
// Only used when no runtime comes first; an unknown command is checked (PF2's cost). rg is left out (--pre runs).
const FILE_READERS = new Set(['cat', 'head', 'tail', 'less', 'grep', 'ls', 'wc', 'diff', 'cp', 'mv', 'rm', 'echo',
  'get-content', 'select-string']);
// Owner 2026-12-07: readers that never run a word they are given, so a bare `ekb` after them is a search word or a
// file name (`grep -rn ekb src`). Not echo, cp, mv or rm (they can build a script), rg (--pre runs) or git (bisect run).
const PURE_READERS = new Set(['cat', 'head', 'tail', 'less', 'grep', 'ls', 'wc', 'diff', 'get-content', 'select-string']);
// Final review I2: commands besides the readers that take files and never run them, for the wildcard-only glob rule.
const FILE_TAKERS = new Set(['rmdir', 'remove-item', 'del', 'erase', 'copy-item', 'move-item']);
// git subcommands that never run a path they are given. Options with a value are skipped; -c ends the exemption.
const GIT_READS = new Set(['add', 'diff', 'log', 'show', 'status', 'rm', 'mv', 'blame', 'commit', 'restore', 'checkout']);
export const GIT_VALUE_OPTIONS = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);
// Above this length the guard denies instead of reading (a slow check would time the hook out).
const MAX_LENGTH = 20_000;
// Global Constraints: the guard allowlist (design, literal). restore also needs --to.
const ALLOW = new Set(['search', 'get', 'history', 'audit', 'health', 'review-due', 'component', 'backup', 'export',
  'init', 'migrate', 'restore', 'browse']);
// What a CLI fed by xargs or parallel may run: they can append any option, so only commands that write nothing.
const READS = new Set(['search', 'get', 'history', 'audit', 'health', 'review-due', 'component']);
const SKIP = new Set(['--json', '--help', '--version', '--']);
const MAX_DEPTH = 8;
// Characters read across the whole recursion of one guardReason call (two shells, two comment readings, eight levels).
// Past it the guard blocks rather than run into the hook timeout, which does not block (security review).
const WORK_BUDGET = 400_000;
type Work = { left: number };

function slash(p: string): string {
  return p.toLowerCase().replace(/\\/g, '/');
}
/** A Git Bash /c/... path is c:/... on Windows. */
function drive(p: string): string {
  return process.platform === 'win32' ? p.replace(/^\/([a-z])(\/|$)/i, '$1:/') : p;
}

/** Rule 3's spellings of a word: `\` read as `/`; `\`, `^` and backticks removed; empty expansions removed; and,
 * for a word without whitespace, its pieces around `$ ( ) { } = < > @ & ! ,` and backticks (`$(ekb`, `X=$(ekb`). */
function forms(text: string): string[] {
  const lower = text.toLowerCase();
  const a = lower.replace(/\\/g, '/');
  const b = lower.replace(/[\\^`]/g, '');
  const c = a.replace(/\$\{[^}]*\}|\$\(\s*\)|`\s*`|\$[a-z_][a-z0-9_]*/g, '').replace(/[\^`]/g, '');
  const all = [a, b, c];
  if (!/\s/.test(text)) for (const f of [a, c]) all.push(...f.split(/[$(){}=<>@&!,`]/).filter(Boolean));
  return [...new Set(all)];
}
const base = (f: string) => path.posix.basename(f).replace(/\.exe$/, '');
const named = (w: Word, set: Set<string>) => forms(w.text).some((f) => set.has(base(f)));

function isMain(f: string, cwd: string, afterCd: boolean): boolean {
  const p = drive(f);
  const abs = slash(path.resolve(cwd, p));
  const glob = /[*?[{]/.test(p);
  // F4: any checkout's or install's entry point, so the guard run from the installed package still covers this one.
  // Read on the normalized path (`.` and `..` resolved) and with or without the extension (security review).
  if (/(^|\/)(src|dist)\/cli\/main(\.[jt]s)?$/.test(path.posix.normalize(p))) return true;
  if (MAINS.some((m) => (glob ? path.matchesGlob(m, abs) : m === abs))) return true;
  // PF3: after a cd the relative word resolves against a folder the guard does not know; match its file name.
  const name = path.posix.basename(p);
  return afterCd && !path.isAbsolute(p) && ['main.ts', 'main.js'].some((m) => (glob ? path.matchesGlob(m, name) : m === name));
}

/** The segment's command, as a whole word, reads its file arguments and never runs them. */
function readsFiles(seg: Word[]): boolean {
  const first = seg[0]!;
  if (first.unresolved) return false;
  const name = base(slash(first.text));
  if (name !== 'git') return FILE_READERS.has(name);
  for (let i = 1; i < seg.length; i++) {
    const t = seg[i]!.text;
    if (t.startsWith('-c') || t.startsWith('--config-env') || t.startsWith('--exec-path')) return false;
    if (GIT_VALUE_OPTIONS.has(t)) i++;
    else if (!t.startsWith('-')) return GIT_READS.has(t);
  }
  return false;
}

const ASSIGNMENT = /^[a-z_][a-z0-9_]*=/i;
const NUMBER = /^\d+(\.\d+)?[smhd]?$/;

/** The index of the segment's command word: every earlier word is an assignment, an option, a number or a wrapper. */
function commandEnd(seg: Word[]): number {
  let i = 0;
  while (i < seg.length - 1) {
    const w = seg[i]!;
    if (!(ASSIGNMENT.test(w.text) || w.text.startsWith('-') || NUMBER.test(w.text) || named(w, WRAPPERS))) break;
    i++;
  }
  return i;
}

/** A program name `ekb`, with any folder and any extension (I2). */
const isEkbProgram = (f: string): boolean => base(f).replace(/\.[a-z0-9]+$/, '') === 'ekb';

/** What the segment and the whole command say about a word, gathered once per segment. `runtime`: a runtime word
 * comes earlier in the segment. `reader`: readsFiles(seg). `exempt`: the reader exemption may apply (see check).
 * `end`: commandEnd(seg). `takesFiles`: the exemption applies and the segment's command is a reader or in FILE_TAKERS. */
type Place = { cwd: string; afterCd: boolean; runtime: boolean; reader: boolean; exempt: boolean; end: number; takesFiles: boolean;
  called: boolean; data: boolean };

function isCli(seg: Word[], k: number, p: Place): boolean {
  const w = seg[k]!;
  // I3c: a reader never runs a file it was given whole, unless its output goes on to a shell or a feeder. A glob is
  // still a whole word (I3b): a reader reads the files it expands to.
  // The bare name and the shims are the CLI even under a reader: `git bisect run ekb` runs it (re-review).
  const fs = forms(w.text);
  // Final review I2 (fails closed): a basename of wildcards only (`src/*`, `dist/*.*`) is not a shim spelling only as
  // an argument of a command that takes files and never runs them, with no runtime before it, in plain command text.
  const takesFiles = p.takesFiles && !p.runtime && k > p.end;
  const shimGlob = (f: string) => !p.called && /[*?[]/.test(f) && f.includes('/') && (!takesFiles || /[a-z0-9]/.test(path.posix.basename(f)))
    && SHIMS.some((n) => path.matchesGlob(n, path.posix.basename(f)));
  // `data`: the segment's command is a pure reader in plain text with no shell or feeder in the command; a resolved
  // argument of it named `ekb` is read, never run. Shim spellings stay the CLI.
  const dataWord = p.data && !p.runtime && k > p.end && !w.unresolved;
  if (fs.some((f) => (f === 'ekb' && !dataWord) || SHIM.test(f) || NPM_SHIM.test(f) || shimGlob(f))) return true;
  const globOnly = /^[^$`(){}%]*$/.test(w.text);
  if (p.reader && !p.runtime && p.exempt && (!w.unresolved || globOnly)) return false;
  // I2: an ekb program by any path, where the shell runs it: the command word, or the first word of a substitution.
  // A path ending in this repository's folder name as an argument (`git -C .../EKB`) is not in command position.
  // F1b: only an unquoted `(`, or a `$(` or backtick, opens a command; the parser marks each as unresolved.
  const opened = !w.unresolved ? [] : [...w.text.toLowerCase().replace(/\\/g, '/').matchAll(/(?:\$\(|`|\()\s*([^\s$(){}=<>@&!,`]+)/g)].map((m) => m[1]!);
  if ([...(k <= p.end && !ASSIGNMENT.test(w.text) ? fs : []), ...opened].some(isEkbProgram)) return true;
  // A glob in command position the shell may expand to the CLI. `[` and `[[` are the test builtins (F7).
  if (k <= p.end && w.unresolved && /[*?[]/.test(w.text) && w.text !== '[' && w.text !== '[[') {
    const name = path.posix.basename(slash(w.text));
    if (['ekb', ...SHIMS].some((n) => { try { return path.matchesGlob(n, name); } catch { return false; } })) return true;
  }
  if (!fs.some((f) => isMain(f, p.cwd, p.afterCd))) return false;
  // PF2: this checkout's main.ts or main.js is the CLI with or without a runtime. The one exception is a whole word
  // naming it as a file argument of a reader, with no runtime before it.
  const plain = globOnly && isMain(fs[0]!, p.cwd, p.afterCd);
  return !(plain && !p.runtime && p.reader);
}

/** What rules 4 and 5 need to know about the whole segment, gathered once so checking stays linear. */
// lastTo: the last --to, which counts only after the CLI word (I1). --replace-live anywhere in the segment blocks.
type SegFacts = { lastUnresolved: number; replaceLive: boolean; lastTo: number };
function facts(seg: Word[]): SegFacts {
  let lastUnresolved = -1;
  let replaceLive = false;
  let lastTo = -1;
  seg.forEach((w, i) => {
    if (w.unresolved) lastUnresolved = i;
    const f = w.text.toLowerCase().replace(/[\\^`]/g, '');
    if (f.startsWith('--replace-live')) replaceLive = true;
    if (f === '--to' || f.startsWith('--to=')) lastTo = i;
  });
  return { lastUnresolved, replaceLive, lastTo };
}

// The CLI's subcommands that the allowlist refuses (restore only without --to or with --replace-live).
const OWNER = new Set(['review', 'archive', 'restore', 'setup', 'uninstall', 'gate', 'receipt', 'hook', 'approve', 'reject']);

/** A bare `ekb` a pure reader was given (see isCli): still blocked when an owner subcommand follows it, so a reader
 * name planted on PATH by an earlier call cannot run one (commit security review 2026-12-07). */
function ownerAfterData(seg: Word[], k: number, f: SegFacts): string | null {
  const sub = seg[subAt(seg, k)]?.text.toLowerCase();
  return sub !== undefined && OWNER.has(sub) ? subcommandReason(seg, k, f, false) : null;
}

/** The index of the subcommand after the CLI word at k: options the CLI takes anywhere and attached redirects skipped. */
function subAt(seg: Word[], k: number): number {
  let i = k + 1;
  for (;;) {
    const t = seg[i]?.text.toLowerCase();
    if (t === undefined) break;
    if (SKIP.has(t) || t.startsWith('--cwd=')) i++;
    else if (t === '--cwd') i += 2;
    // F1c: an unquoted redirection with its target attached (`2>/dev/null`, `>out.txt`) is not the subcommand. A bare
    // operator is never skipped: the parser cuts `2>&1` and `>|` at `&` and `|`, so the subcommand may follow it in
    // the next segment (security review B1).
    else if (!seg[i]!.quoted && /^\d*(>>?|<)[^<>&|]+$/.test(t)) i++;
    else break;
  }
  return i;
}

/** Rules 4 and 5 for the CLI word at k. `fed`: xargs or parallel comes earlier and appends the subcommand. */
function subcommandReason(seg: Word[], k: number, f: SegFacts, fed: boolean): string | null {
  if (f.lastUnresolved >= k) return 'a word after the CLI holds a character the guard cannot resolve';
  const i = subAt(seg, k);
  if (i >= seg.length) return fed ? 'xargs or parallel supplies the subcommand' : null;
  const sub = seg[i]!.text.toLowerCase();
  if (!ALLOW.has(sub)) return `ekb ${sub} is not on the allowlist`;
  if (fed && !READS.has(sub)) return `xargs or parallel can append options to ekb ${sub}`;
  if (sub === 'restore') {
    if (f.replaceLive) return 'ekb restore --replace-live replaces the live database';
    if (f.lastTo <= k) return 'ekb restore needs --to';
  }
  return null;
}

/** Reads text in one shell. `exempt`: the enclosing command allows the reader exemption. It applies only to a command
 * of plain text (see open below) with no shell or feeder in command position (security review). In bash a bare carriage return is part of a word, which
 * the guard does not model, so it blocks. */
function check(text: string, mode: Mode, cwd: string, afterCd: boolean, depth: number, exempt: boolean, work: Work):
  string | null {
  if (depth > MAX_DEPTH) return 'the command nests shell strings too deeply to read';
  if (mode === 'ps' && text.includes('<#')) return 'the guard cannot read PowerShell block comments';
  // PowerShell reads U+2018-U+201B as single quotes and U+201C-U+201E as double quotes (final review I1).
  if (mode === 'ps' && /[‘-„]/.test(text)) return 'the guard cannot read PowerShell curly quotes; use plain quotes';
  if (mode === 'bash' && /\r(?!\n)/.test(text)) return 'a carriage return that does not end a line';
  // ANSI-C escapes (`$'\x65kb'`) are not modelled, so any such quoting blocks (security review).
  // Bash joins backslash-newline lines before it reads quoting, so the test runs on the joined text.
  if (mode === 'bash' && text.replace(/\\\n/g, '').includes("$'")) return "the guard cannot read $'...' quoting; use plain quotes";
  // A comment the guard drops may be text the shell runs (`<# ... #>`, `(( 1 # ))`), and text the guard keeps may hide
  // a line the shell runs: read both ways, block if either blocks (re-review N1).
  for (const comments of text.includes('#') ? [true, false] : [true]) {
    work.left -= text.length;
    if (work.left < 0) return 'the command is too complex for the guard to check';
    const r = read(segments(text, mode, comments), text, mode, cwd, afterCd, depth, exempt, work);
    if (r) return r;
  }
  return null;
}

function read(segs: Word[][], text: string, mode: Mode, cwd: string, afterCd: boolean, depth: number, exempt: boolean,
  work: Work): string | null {
  const ends = segs.map(commandEnd);
  const piped = segs.some((seg, i) => seg.slice(0, ends[i]! + 1).some((w) => named(w, SHELLS) || named(w, FEEDERS)));
  // Only plain text: letters, digits, space, `. / : = , + -`, the globs `* ?` and the separators `; &`. Quotes,
  // escapes, expansions, pipes and redirections all turn the exemption off (security review).
  const open = exempt && !piped && /^[\w\s./:=,+*?;&-]*$/.test(text);
  // Plain text plus straight quotes only (no `$`, backtick, escape, pipe or redirect), so Bash and PowerShell split
  // it into the same words (security review 3's concern); nested shell strings inherit exempt, which a shell clears.
  // One statement only: an earlier one can rebind the reader's name (alias, hash, Copy-Item alias:, PATH), however it is
  // spelled (adversarial review 2026-12-07). A file planted on PATH by an earlier call is the parked R-22 class.
  const plainReads = exempt && segs.length === 1 && !piped && /^[\w\s./:=,+*?'"-]*$/.test(text);
  for (const [i, seg] of segs.entries()) {
    const shell = seg.findIndex((w) => named(w, RUNNERS));
    const segFacts = facts(seg);
    const reader = readsFiles(seg);
    let runtime = false;
    let fed = false;
    // F1: after an allowed CLI call, a wildcard word is its argument (`--glob ".claude/**"`), not a shim spelling. An
    // unquoted wildcard after it is already blocked as unresolved, and a literal ekb word is still read.
    let called = false;
    const takesFiles = open && seg.length > 0 && (reader || (!seg[0]!.unresolved && FILE_TAKERS.has(base(slash(seg[0]!.text)))));
    // The reader is a bare name (no folder, no extension), so the shell finds the real one by PATH.
    const data = plainReads && seg.length > 0 && !seg[0]!.quoted && PURE_READERS.has(seg[0]!.text.toLowerCase());
    for (let k = 0; k < seg.length; k++) {
      const w = seg[k]!;
      // Rule 2: a shell's string argument, and a substitution inside double quotes, run as commands.
      const inner = (shell >= 0 && k > shell && /\s/.test(w.text)) || (w.quoted && w.unresolved && /\$\(|`/.test(w.text));
      if (inner) {
        for (const m of ['bash', 'ps'] as const) {
          const r = check(w.text, m, cwd, afterCd, depth + 1, open, work);
          if (r) return r;
        }
      }
      if (isCli(seg, k, { cwd, afterCd, runtime, reader, exempt: open, end: ends[i]!, takesFiles, called, data })) {
        const r = subcommandReason(seg, k, segFacts, fed);
        if (r) return r;
        called = true;
      } else if (data && !runtime && k > ends[i]! && !w.unresolved && forms(w.text).includes('ekb')) {
        const r = ownerAfterData(seg, k, segFacts);
        if (r) return r;
      }
      runtime ||= named(w, RUNTIMES);
      fed ||= named(w, FEEDERS);
    }
    if (seg.length && named(seg[0]!, CDS)) afterCd = true;
  }
  return null;
}

export const TOO_LONG = `the command is too long for the guard to check (over ${MAX_LENGTH} characters)`;

/** null allows the command; a string is the reason it is blocked. `mode` is the shell that runs the command (the
 * Bash or PowerShell tool), and the top level is read in it alone (I3a). Without a mode, and for every shell string
 * nested inside, Bash and PowerShell read quotes and escapes differently, so it is read both ways and blocked if
 * either reading runs a blocked command. */
export function guardReason(command: string, cwd: string, mode?: Mode): string | null {
  if (command.length > MAX_LENGTH) return TOO_LONG;
  const dir = drive(cwd.replace(/\\/g, '/'));
  const work = { left: WORK_BUDGET };
  for (const m of mode ? [mode] : (['bash', 'ps'] as const)) {
    const r = check(command, m, dir, false, 0, true, work);
    if (r) return r;
  }
  return null;
}
