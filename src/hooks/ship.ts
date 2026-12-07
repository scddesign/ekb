// Which shell commands ship work (design, Review Focus 5). Pure: the caller supplies the branch lookup.
// Advisory only: a ship command inside a `bash -c` string is not matched.
import { regexTest } from '../services/patterns.ts';
import { GIT_VALUE_OPTIONS, segments, type Word } from './owner-guard.ts';

const DEFAULT_BRANCH = /^(main|master)$/;

/** A word's program name: no directory, no .exe/.cmd, lower case. */
const prog = (w: string): string => (w.split(/[\\/]/).pop() ?? w).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

/** `HEAD:main`, `+main` and `refs/heads/master` all name the default branch; `main-backup` does not. */
const targetsDefault = (spec: string): boolean =>
  DEFAULT_BRANCH.test((spec.replace(/^\+/, '').split(':').pop() ?? '').replace(/^refs\/heads\//, ''));

function isGitPush(words: string[], branch: () => string | null): boolean {
  const i = words.findIndex((w, k) => prog(w) === 'git' && k < words.length - 1);
  if (i < 0) return false;
  let k = i + 1;
  while (k < words.length && words[k]!.startsWith('-')) k += words[k] === '-c' || GIT_VALUE_OPTIONS.has(words[k]!) ? 2 : 1;
  if (words[k] !== 'push') return false;
  const rest = words.slice(k + 1);
  if (rest.includes('--all') || rest.includes('--mirror')) return true;
  const args = rest.filter((w) => !w.startsWith('-'));
  if (args.slice(1).some(targetsDefault)) return true;
  if (args.length >= 2 && !args.slice(1).includes('HEAD')) return false;
  const b = branch();
  return b !== null && DEFAULT_BRANCH.test(b);
}

const consecutive = (words: string[], a: string, b: string): boolean =>
  words.some((w, k) => prog(w) === a && words[k + 1] === b);

/** branch() is called only when a git push names no refspec. */
export function isShipCommand(command: string, o: { branch: () => string | null; extra?: unknown; ps?: boolean }): boolean {
  const data = (w: Word): boolean => w.quoted && /\s/.test(w.text) && !/^(git|npm|gh)$/.test(prog(w.text));
  for (const seg of segments(command, o.ps ? 'ps' : 'bash')) {
    // A quoted word holding whitespace is data; an empty marker keeps it from joining its neighbours.
    const words = seg.map((w) => (data(w) ? '\0' : w.text));
    if (words.some((w, k) => prog(w) === 'gh' && words[k + 1] === 'pr' && words[k + 2] === 'merge')) return true;
    if (consecutive(words, 'npm', 'publish') || isGitPush(words, o.branch)) return true;
  }
  if (Array.isArray(o.extra)) {
    for (const src of o.extra) {
      if (typeof src !== 'string') continue;
      try {
        if (regexTest(src, command)) return true;
      } catch (e) {
        // An invalid pattern is skipped; the first timeout ends the list with no match from it.
        if ((e as { code?: unknown }).code === 'REGEX_TIMEOUT') break;
      }
    }
  }
  return false;
}
