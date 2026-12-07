import vm from 'node:vm';
import type { ProjectMarker } from '../project/discover.ts';
import { EkbError } from '../repo/errors.ts';

export const REGEX_MS = 250;

/**
 * RegExp.test with a hard time limit. The pattern and the text enter the context as data, so a runaway
 * backtracking pattern is stopped by the vm timeout instead of hanging the process.
 * A SyntaxError from the new context is another realm's, so it is told apart by code, not by instanceof.
 */
export function regexTest(source: string, text: string, ms = REGEX_MS): boolean {
  try {
    return vm.runInNewContext('new RegExp(src).test(text)', { src: source, text }, { timeout: ms }) as boolean;
  } catch (e) {
    if ((e as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new EkbError('REGEX_TIMEOUT');
    throw new EkbError('REGEX_INVALID');
  }
}

/** The first gate key, in marker order, whose pattern matches the command; a bad shape or an invalid pattern is skipped. */
export function suiteForCommand(marker: ProjectMarker, command: string): string | null {
  const gate: unknown = marker.gate;
  if (typeof gate !== 'object' || gate === null || Array.isArray(gate)) return null;
  for (const [suite, re] of Object.entries(gate)) {
    if (typeof re !== 'string') continue;
    try {
      if (regexTest(re, command)) return suite;
    } catch (e) {
      if ((e as { code?: unknown }).code === 'REGEX_TIMEOUT') {
        throw new EkbError('VALIDATION', `the gate pattern of suite ${suite} took more than ${REGEX_MS} ms on this command`,
          `simplify gate.${suite} in .ekb/project.json`);
      }
    }
  }
  return null;
}
