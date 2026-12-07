import { openProjectDb } from '../../src/db/open.ts';
import { findProject } from '../../src/project/discover.ts';

const [root, startAt, rounds] = process.argv.slice(2) as [string, string, string];
// Block (not spin) until the shared start time so every opener hits the new file together.
const wait = Number(startAt) - Date.now();
if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
try {
  for (let i = 0; i < Number(rounds); i++) openProjectDb(findProject(root)!).close();
} catch (e) {
  console.error(e instanceof Error ? e.stack : String(e));
  process.exit(1);
}
