import { EkbError } from '../../repo/errors.ts';
import { startBrowse } from '../../services/browse.ts';
import type { Command } from '../run.ts';

export const BROWSE: Record<string, Command> = {
  browse: {
    usage: 'browse [--port <n>]',
    options: { port: { type: 'string' } },
    run: async ({ opts, cwd, io }) => {
      const port = opts.port === undefined ? 4777 : Number(opts.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new EkbError('VALIDATION', '--port must be 0-65535');
      const server = await startBrowse(cwd, port);
      const addr = server.address();
      const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}`;
      io.out(`EKB browser (read-only): ${url}\nPress Ctrl+C to stop.`);
      // Runs until the process is stopped.
      await new Promise((resolve) => server.once('close', resolve));
      return { url };
    },
    text: () => 'stopped',
  },
};
