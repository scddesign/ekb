import path from 'node:path';
import { isInstalledCopy } from '../../install/claude.ts';
import type { Change, Plan } from '../../install/files.ts';
import { planSetup } from '../../install/setup.ts';
import { planProjectUninstall, planUninstall } from '../../install/uninstall.ts';
import { EkbError } from '../../repo/errors.ts';
import type { Io } from '../io.ts';
import type { Command } from '../run.ts';

type Result = { applied: boolean; changes: Change[]; warnings: string[]; again: string };

const SKIPS = ['mcp', 'hooks', 'note', 'skill'];

/** One line per change, then the outcome (ruling 4: no prompts; --apply makes the changes). */
function text(r: Result): string {
  const todo = r.changes.some((c) => c.action !== 'left alone');
  const last = !todo ? 'nothing to change' : r.applied ? 'applied' : `not applied: run ${r.again}`;
  return [...r.changes.map((c) => `${c.action}  ${c.target}  ${c.what}`), last].join('\n');
}

/** Prints the warnings, applies the plan with --apply when it changes anything. */
async function carryOut(plan: Plan, apply: boolean, io: Io, again: string): Promise<Result> {
  for (const w of plan.warnings) io.err(`warning: ${w}`);
  const applied = apply && plan.changes.some((c) => c.action !== 'left alone');
  if (applied) await plan.apply();
  return { applied, changes: plan.changes, warnings: plan.warnings, again };
}

export const INSTALL: Record<string, Command> = {
  setup: {
    usage: 'setup [--apply] [--global on|off] [--strict on|off] [--skip mcp|hooks|note|skill]...',
    options: { apply: { type: 'boolean' }, global: { type: 'string' }, strict: { type: 'string' }, skip: { type: 'string', multiple: true } },
    run: async ({ opts, io }): Promise<Result> => {
      // Ruling 3: the live install is never the checkout.
      if (!isInstalledCopy(io.packageRoot)) {
        throw new EkbError('VALIDATION', `setup runs from an installed copy, not from ${io.packageRoot}`,
          'install the package: npm pack, then npm install -g ekb-<version>.tgz');
      }
      const skip = (opts.skip as string[] | undefined) ?? [];
      const bad = skip.find((s) => !SKIPS.includes(s));
      if (bad !== undefined) throw new EkbError('VALIDATION', `--skip takes mcp, hooks, note or skill, not ${bad}`);
      const global = opts.global;
      if (global !== undefined && global !== 'on' && global !== 'off') throw new EkbError('VALIDATION', `--global takes on or off, not ${String(global)}`);
      const strict = opts.strict;
      if (strict !== undefined && strict !== 'on' && strict !== 'off') throw new EkbError('VALIDATION', `--strict takes on or off, not ${String(strict)}`);
      return carryOut(planSetup({ ...(global ? { global } : {}), ...(strict ? { strict } : {}), skip }, io), opts.apply === true, io, 'ekb setup --apply');
    },
    text: (r) => text(r as Result),
  },
  // Spec 9.1: owner only (the guard and a deny rule block it for agents); it needs no installed copy.
  uninstall: {
    usage: 'uninstall [--project] [--to <dir>] [--delete-data] [--apply]',
    options: { project: { type: 'boolean' }, to: { type: 'string' }, 'delete-data': { type: 'boolean' }, apply: { type: 'boolean' } },
    run: async ({ opts, cwd, io }): Promise<Result> => {
      const deleteData = opts['delete-data'] === true;
      const to = opts.to as string | undefined;
      if (to !== undefined && opts.project !== true) throw new EkbError('VALIDATION', '--to goes with --project');
      const plan = opts.project === true
        ? planProjectUninstall(cwd, { ...(to !== undefined ? { to: path.resolve(cwd, to) } : {}), deleteData })
        : planUninstall({ deleteData }, io);
      const again = ['ekb uninstall', ...(opts.project === true ? ['--project'] : []), ...(to !== undefined ? [`--to ${to}`] : []),
        ...(deleteData ? ['--delete-data'] : []), '--apply'].join(' ');
      return carryOut(plan, opts.apply === true, io, again);
    },
    text: (r) => text(r as Result),
  },
};
