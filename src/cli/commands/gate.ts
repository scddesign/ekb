import { findProject } from '../../project/discover.ts';
import { EkbError } from '../../repo/errors.ts';
import { gateText, type GateItem, type GateResult, runGate } from '../../services/gate.ts';
import { checkReceipt, type ReceiptCheck } from '../../services/receipts.ts';
import { overrideGate, suiteForCommand } from '../../services/preconditions.ts';
import { escapeForDisplay } from '../../services/validate.ts';
import { type Command, inContext } from '../run.ts';

type TestResult = { suite: string | null; decision: 'pass' | 'blocked' | 'none'; items: GateItem[]; run_id: string | null };

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const need = (v: unknown, opt: string): string => {
  const s = str(v);
  if (s === undefined) throw new EkbError('VALIDATION', `${opt} is required`);
  return s;
};

/** Owner-only by the PreToolUse guard (`gate` is not allowlisted) and by the deny rules for `gate override`. */
export const GATE: Record<string, Command> = {
  'gate test': {
    // Ruling F13: any non-zero exit fails closed for a runner. 3 is a missing database only; a corrupt one is 1.
    usage: 'gate test --command <cmd> [--session <id>]',
    options: { command: { type: 'string' }, session: { type: 'string' } },
    run: async (inv): Promise<TestResult> => {
      const command = need(inv.opts.command, '--command');
      const loc = findProject(inv.cwd);
      if (!loc) throw new EkbError('PROJECT_NOT_INITIALIZED', `No EKB project at or above ${inv.cwd}`, 'run ekb init');
      const suite = suiteForCommand(loc.marker, command);
      if (suite === null) return { suite: null, decision: 'none', items: [], run_id: null };
      const r = await runGate(loc, suite, { command, channel: 'cli', sessionId: str(inv.opts.session) });
      return { suite: r.suite, decision: r.decision, items: r.items, run_id: r.runId };
    },
    text: (res) => {
      const r = res as TestResult;
      if (r.decision === 'none') return 'no gate matches this command';
      if (r.decision === 'blocked') return gateText({ suite: r.suite!, decision: r.decision, items: r.items, runId: r.run_id! } satisfies GateResult);
      return [`pass  ${escapeForDisplay(r.suite!)}`,
        ...r.items.map((i) => `${i.result}  ${i.ref}  ${escapeForDisplay(i.detail)}`)].join('\n');
    },
    exit: (res) => ((res as TestResult).decision === 'blocked' ? 2 : 0),
  },
  'gate override': {
    usage: 'gate override <ref> --suite <suite> --hours <n> --reason <text>',
    options: { suite: { type: 'string' }, hours: { type: 'string' }, reason: { type: 'string' } },
    run: (inv) => {
      const ref = inv.args[0];
      if (ref === undefined) throw new EkbError('VALIDATION', 'a ref is required');
      const suite = need(inv.opts.suite, '--suite');
      const hours = Number(need(inv.opts.hours, '--hours'));
      const reason = need(inv.opts.reason, '--reason');
      return inContext(inv.cwd, (ctx) => overrideGate(ctx, { ref, suite, hours, reason }));
    },
    text: (res) => {
      const r = res as { ref: string; suite: string; until: string };
      return `overridden  ${r.ref}  ${escapeForDisplay(r.suite)}  until ${r.until}`;
    },
  },
  'receipt check': {
    usage: 'receipt check --session <id> (--suite <suite> | --stage <stage>)',
    options: { session: { type: 'string' }, suite: { type: 'string' }, stage: { type: 'string' } },
    run: (inv) => {
      const sessionId = need(inv.opts.session, '--session');
      return inContext(inv.cwd, (ctx) => checkReceipt(ctx, { sessionId, suite: str(inv.opts.suite), stage: str(inv.opts.stage) }));
    },
    text: (res) => {
      const r = res as ReceiptCheck;
      if (!r.ok) return `no receipt: ${r.reason}`;
      return `ok  ${r.receipt!.tool}  ${r.receipt!.at}  ${r.receipt!.returned.map(escapeForDisplay).join(', ')}`;
    },
    exit: (res) => ((res as ReceiptCheck).ok ? 0 : 1),
  },
};
