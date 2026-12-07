import path from 'node:path';
import { EkbError } from '../../repo/errors.ts';
import { exportJson, exportVault } from '../../services/export.ts';
import { type Command, inContext } from '../run.ts';

export const EXPORT: Record<string, Command> = {
  export: {
    usage: 'export --format json|md --to <dir> [--global]',
    options: { format: { type: 'string' }, to: { type: 'string' }, global: { type: 'boolean' } },
    run: ({ opts, cwd }) => {
      const f = opts.format;
      if ((f !== 'json' && f !== 'md') || typeof opts.to !== 'string') {
        throw new EkbError('VALIDATION', '--format json|md and --to <dir> are required');
      }
      const to = path.resolve(cwd, opts.to);
      const scope = opts.global === true ? 'global' : 'project';
      return inContext(cwd, (ctx) => (f === 'json' ? exportJson(ctx, scope, to) : exportVault(ctx, scope, to)),
        { globalOnly: scope === 'global' });
    },
  },
};
