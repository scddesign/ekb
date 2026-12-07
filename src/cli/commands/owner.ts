import { EkbError } from '../../repo/errors.ts';
import { archiveRecord } from '../../services/records.ts';
import { resolveEntry } from '../../services/refs.ts';
import { AGENT_HEADING, markReviewed, reviewLine, type ReviewItem, type ReviewLists, reviewLists, UNREVIEWED_HEADING } from '../../services/review.ts';
import { escapeForDisplay } from '../../services/validate.ts';
import { type Command, inContext } from '../run.ts';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Owner-only by the PreToolUse guard, not by the service: one archiveRecord call in a plain context. */
export const OWNER: Record<string, Command> = {
  archive: {
    usage: 'archive <ref> --reason <text>',
    options: { reason: { type: 'string' } },
    run: (inv) => {
      const ref = inv.args[0];
      if (ref === undefined) throw new EkbError('VALIDATION', 'a ref is required');
      const reason = str(inv.opts.reason);
      if (reason === undefined) throw new EkbError('VALIDATION', '--reason is required');
      return inContext(inv.cwd, (ctx) => archiveRecord(ctx, { ref, expectedRevision: resolveEntry(ctx, ref).row.revision, reason }));
    },
  },
  review: {
    usage: 'review [<ref>...] [--note <text>] [--all-agent-reviewed]',
    options: { note: { type: 'string' }, 'all-agent-reviewed': { type: 'boolean' } },
    run: (inv) => {
      const all = inv.opts['all-agent-reviewed'] === true;
      const note = str(inv.opts.note);
      if (!inv.args.length && !all) {
        if (note !== undefined) throw new EkbError('VALIDATION', '--note needs a ref or --all-agent-reviewed');
        return inContext(inv.cwd, (ctx) => reviewLists(ctx));
      }
      return inContext(inv.cwd, (ctx) => markReviewed(ctx, { refs: inv.args.length ? inv.args : undefined, allAgentReviewed: all || undefined, note }));
    },
    text: (r) => {
      const x = r as Partial<ReviewLists & { marked: ReviewItem[]; unchanged: ReviewItem[] }>;
      if (x.marked && x.unchanged) {
        const line = (verb: string, i: ReviewItem) => `${verb}  ${i.ref}@${i.revision}  ${escapeForDisplay(i.status)}  ${escapeForDisplay(i.title)}`;
        return [...x.marked.map((i) => line('owner-reviewed', i)), ...x.unchanged.map((i) => line('unchanged', i))].join('\n');
      }
      const { unreviewed = [], agent_reviewed: agentReviewed = [] } = x;
      const group = (h: string, items: ReviewItem[]) => (items.length ? [h, ...items.map((i) => `  ${reviewLine(i)}`)] : []);
      const lines = [...group(UNREVIEWED_HEADING, unreviewed), ...group(AGENT_HEADING, agentReviewed)];
      return lines.length ? lines.join('\n') : 'nothing awaiting review';
    },
  },
};
