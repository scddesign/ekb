import { openProjectDb } from '../../src/db/open.ts';
import { findProject } from '../../src/project/discover.ts';
import { getEntry, updateEntry } from '../../src/repo/entries.ts';
import { EkbError } from '../../src/repo/errors.ts';

const [root, entryId, iterations, name, startAt] = process.argv.slice(2) as [string, string, string, string, string?];
const db = openProjectDb(findProject(root)!);
let ok = 0, stale = 0, busy = 0, consecutiveBusy = 0;
try {
  // Line all workers up on a shared start time so they really contend.
  if (startAt) while (Date.now() < Number(startAt)) { /* spin */ }
  for (let i = 0; i < Number(iterations);) {
    try {
      const cur = getEntry(db, entryId)!;
      const counter = (cur.ext as { counter: number }).counter;
      updateEntry(db, entryId, cur.revision, { ext: { counter: counter + 1 } }, name, 'increment');
      ok++; i++; consecutiveBusy = 0;
    } catch (e) {
      if (e instanceof EkbError && e.code === 'STALE_REVISION') { stale++; consecutiveBusy = 0; }
      else if (e instanceof EkbError && e.code === 'BUSY') {
        busy++;
        if (++consecutiveBusy > 20) throw e;
      } else throw e;
    }
  }
} catch (e) {
  console.error(`${name}: ${e instanceof Error ? e.stack : String(e)}`);
  db.close();
  process.exit(1);
}
db.close();
console.log(JSON.stringify({ ok, stale, busy }));
