import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { guardReason, type Mode } from '../../src/hooks/owner-guard.ts';
import { blockOf, withBlock } from '../../src/install/files.ts';
import { initProject, type ProjectMarker } from '../../src/project/discover.ts';
import { ROLES } from '../../src/retrieval/roles.ts';
import { regexTest, suiteForCommand } from '../../src/services/patterns.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from '../cli/helpers.ts';

const SKILL = fileURLToPath(new URL('../../skill/ekb-integrate/SKILL.md', import.meta.url));
const MAIN = fileURLToPath(new URL('../../src/mcp/main.ts', import.meta.url));
/** The skill, with CRLF read as LF (a Windows checkout may hold CRLF). */
const TEXT = fs.readFileSync(SKILL, 'utf8').replaceAll('\r\n', '\n');
// Review Focus 4: a root with a space and parentheses, and a root named EKB.
const ROOTS = ['C:/Users/First Last/My Project (v2)', 'C:/src/EKB'];
const GLOBAL_FLAGS = new Set(['--cwd', '--json', '--version', '--help']);

type Fence = { lang: string; lines: string[] };
/** Fenced blocks (opened at column 0) and the lines outside them. */
function parse(): { fences: Fence[]; outside: string[] } {
  const fences: Fence[] = [];
  const outside: string[] = [];
  let cur: Fence | null = null;
  for (const line of TEXT.split('\n')) {
    const open = /^```(\w*)\s*$/.exec(line);
    if (cur) {
      if (line === '```') { fences.push(cur); cur = null; } else cur.lines.push(line);
    } else if (open) cur = { lang: open[1]!, lines: [] };
    else outside.push(line);
  }
  assert.equal(cur, null, 'a fenced block is not closed');
  return { fences, outside };
}
const { fences: FENCES, outside: OUTSIDE } = parse();
/** Inline code spans outside fenced blocks. */
const SPANS = [...OUTSIDE.join('\n').matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);

type Cmd = { line: string; agent: boolean; modes: Mode[] };
/**
 * Ruling 7: a bash or powershell block line, or a span starting `ekb `, is the agent's; a span or text-block line
 * starting `! ` is the owner's, and a text-block line starting `ekb ` a script's.
 */
function commands(): Cmd[] {
  const both: Mode[] = ['bash', 'ps'];
  const out: Cmd[] = [];
  for (const f of FENCES) {
    const own: Mode | null = f.lang === 'bash' ? 'bash' : f.lang === 'powershell' ? 'ps' : null;
    for (const raw of f.lines) {
      const line = raw.trim();
      if (own) { if (line && !line.startsWith('#')) out.push({ line, agent: true, modes: [own] }); }
      else if (f.lang === 'text') {
        if (line.startsWith('! ')) out.push({ line: line.slice(2), agent: false, modes: both });
        else if (line.startsWith('ekb ')) out.push({ line, agent: false, modes: both });
      }
    }
  }
  for (const s of SPANS) {
    if (s.startsWith('ekb ')) out.push({ line: s, agent: true, modes: both });
    else if (s.startsWith('! ')) out.push({ line: s.slice(2), agent: false, modes: both });
  }
  return out;
}

const SAMPLE: Record<string, string> = { name: 'My Project (v2)', glob: 'server/**', key: 'api', ref: 'PC-1', suite: 'unit', n: '2' };
function fill(line: string, root: string): string {
  return line.replace(/<([a-z_-]+)>/g, (_, w: string) => (w === 'root' ? root : SAMPLE[w] ?? 'x'));
}

const jsonBlocks = (): unknown[] => FENCES.filter((f) => f.lang === 'json').flatMap((f) => {
  try { return [JSON.parse(f.lines.join('\n'))]; } catch { return []; }
});
const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

test('the skill is a Claude Code skill named ekb-integrate, started only by the user', () => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(TEXT);
  assert.ok(front, 'no frontmatter');
  assert.match(front[1]!, /^name: ekb-integrate$/m);
  assert.match(front[1]!, /^disable-model-invocation: true$/m);
  const description = /^description: (.*)$/m.exec(front[1]!);
  assert.ok(description && description[1]!.length <= 1024, 'description missing or over 1,024 characters');
  const lines = TEXT.trimEnd().split('\n').length;
  assert.ok(lines <= 300, `${lines} lines`);
  assert.doesNotMatch(TEXT, /\p{Extended_Pictographic}/u);
});

test('the skill has the eleven sections of the plan', () => {
  assert.deepEqual(OUTSIDE.filter((l) => l.startsWith('## ')).map((l) => l.slice(3)), [
    '1. Discovery (read-only)', '2. Knowledge inventory', '3. Approval checkpoint', '4. Initialize the project',
    '5. Migrate knowledge', '6. CLAUDE.md policy and agents', '7. Test gates', '8. Validation', '9. Retire the old store',
    '10. Report and rollback', '11. Repeated execution',
  ]);
});

test('every ekb command in the skill exists, with flags its usage line has (owner decision 1)', async () => {
  const io = fakeIo({ cwd: os.tmpdir() });
  const help = await cli(io, '--help');
  assert.equal(help.code, 0, help.stderr);
  const table = new Map<string, string>();
  for (const l of help.stdout.split('\n')) {
    const m = /^usage: ekb (.*)$/.exec(l.trim());
    if (!m) continue;
    const words: string[] = [];
    for (const w of m[1]!.split(' ')) { if (/^[-<[(]/.test(w)) break; words.push(w); }
    table.set(words.join(' '), m[1]!);
  }
  const found = new Set<string>();
  for (const c of commands()) {
    if (!c.line.startsWith('ekb ')) continue;
    const words = c.line.split(/\s+/).slice(1);
    let usage = '';
    if (!words[0]!.startsWith('-')) {
      const two = words.slice(0, 2).join(' ');
      const key = table.has(two) ? two : words[0]!;
      assert.ok(table.has(key), `${c.line}: ${key} is not a command`);
      found.add(key);
      usage = table.get(key)!;
    }
    const allowed = new Set(usage.match(/--[a-z][a-z-]*/g) ?? []);
    for (const flag of c.line.match(/--[a-z][a-z-]*/g) ?? []) {
      assert.ok(allowed.has(flag) || GLOBAL_FLAGS.has(flag), `${c.line}: ${flag} is not in "${usage}"`);
    }
  }
  for (const k of ['init', 'health', 'component add', 'review', 'setup', 'gate override', 'uninstall']) {
    assert.ok(found.has(k), `the skill never shows ekb ${k}`);
  }
});

test('every EKB tool the skill names is in tools/list, and every argument it shows is in the tool\'s schema (owner decision 1)', async () => {
  const sb = sandbox();
  const client = new Client({ name: 'skill-contract', version: '0.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [MAIN], env: { ...process.env } as Record<string, string>, stderr: 'ignore',
    }));
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {})]));
    const named = [...TEXT.matchAll(/\b(?:mcp__ekb__)?(ekb_[a-z_]+)\b/g)].map((m) => m[1]!);
    assert.ok(named.length > 0);
    for (const n of new Set(named)) assert.ok(tools.has(n), `${n} is not an EKB tool`);
    const shapes = [...TEXT.matchAll(/`(?:mcp__ekb__)?(ekb_[a-z_]+)\(([^)`]*)\)`/g)];
    assert.ok(shapes.length > 0);
    for (const [, name, args] of shapes) {
      for (const a of args!.split(',').map((x) => x.trim()).filter(Boolean)) {
        assert.ok(tools.get(name!)!.includes(a), `${name}: ${a} is not in its input schema`);
      }
    }
  } finally {
    await client.close();
    sb.cleanup();
  }
});

// Owner decision 2026-12-08: the guard blocks only review, setup, uninstall and restore --replace-live. The skill's
// other owner commands (archive, gate override, ...) are the owner's by the skill's policy, not by the guard.
const GUARDED = /^ekb (review|setup|uninstall)\b|--replace-live/;

test('the agent\'s commands pass the owner guard and its owner commands are blocked by it (spec 9.2; Review Focus 4)', () => {
  const cmds = commands();
  assert.ok(cmds.some((c) => c.agent) && cmds.some((c) => GUARDED.test(c.line)));
  for (const root of ROOTS) {
    for (const c of cmds) {
      if (!c.agent && !GUARDED.test(c.line)) continue;
      for (const mode of c.modes) {
        const line = fill(c.line, root);
        const reason = guardReason(line, root, mode);
        assert.equal(reason === null, c.agent, `${mode} in ${root}: ${line}: ${reason ?? 'allowed'}`);
      }
    }
  }
});

test('the skill uses nothing the review model or Phase 4 removed (ruling 9)', () => {
  for (const s of ['ekb approve', 'ekb reject', 'APPROVAL_REQUIRED', '--override-gate', 'Unzip', 'deployable']) {
    assert.ok(!TEXT.includes(s), s);
  }
});

test('every role the skill names exists (spec 10.5)', () => {
  const inSpan = (w: string) => SPANS.some((s) => new RegExp(`\\b${w}\\b`).test(s));
  for (const r of ROLES) assert.ok(inSpan(r), r);
  for (const r of ['tester', 'auditor', 'reviewer']) assert.ok(!inSpan(r), r);
});

test('the gate and ship patterns the skill shows are anchored and fast (ruling 17)', () => {
  const markers = jsonBlocks().filter((b) => isObj(b) && ('gate' in b || 'ship' in b)) as Record<string, any>[];
  assert.ok(markers.length > 0, 'no gate block');
  for (const m of markers) {
    const patterns = [...Object.values(m.gate ?? {}), ...(m.ship ?? [])] as string[];
    for (const p of patterns) {
      assert.match(p, /^(\^|\(\^\|\[;&\|\] \*\))/);
      assert.ok(!p.includes('.*') && !p.includes('.+'), p);
      assert.ok(p.length <= 200, p);
      regexTest(p, 'a'.repeat(20_000));
    }
  }
  const marker = markers[0] as ProjectMarker;
  assert.equal(suiteForCommand(marker, 'npm test'), 'unit');
  assert.equal(suiteForCommand(marker, 'git status'), null);
  // Live check E: an agent ran `npm test; "exit code: $LASTEXITCODE"` and a pattern ending in `( |$)` missed it.
  for (const c of ['npm test; echo done', 'npm test&& echo done', 'npm test|tee out.txt', 'npm test 2>&1']) {
    assert.equal(suiteForCommand(marker, c), 'unit', c);
  }
  assert.equal(suiteForCommand(marker, 'npm testing'), null);
  assert.match(TEXT, /ends with `\(\$\|\[ ;&\|\]\)`/);
  assert.match(TEXT, /`npm test; echo done`/);
});

test('a severity is copied from the source, never invented (live check D)', () => {
  assert.match(TEXT, /`severity` only when the source gives one/);
});

test('the manifest the skill shows has the fixed keys (ruling 13)', () => {
  const m = jsonBlocks().find((b) => isObj(b) && 'items' in b) as Record<string, any> | undefined;
  assert.ok(m, 'no manifest block');
  assert.deepEqual(Object.keys(m), ['version', 'project', 'components', 'items', 'retired']);
  assert.deepEqual(Object.keys(m.items[0]), ['source_key', 'path', 'anchor', 'file_hash', 'scope', 'category', 'disposition',
    'args', 'ref', 'created', 'retire']);
});

/** Section 9 of the skill, as text. */
const RETIRE = /^## 9\. [\s\S]*?(?=^## 10\. )/m.exec(TEXT)?.[0] ?? '';
const RETIRE_BASH = /^```bash\n([\s\S]*?)^```$/m.exec(RETIRE)?.[1]?.split('\n').filter(Boolean) ?? [];

test('the retirement commands pass the guard, with a path list after the commit message (spec 11.3)', () => {
  assert.ok(RETIRE_BASH.length > 0, 'no bash block in section 9');
  assert.ok(RETIRE_BASH.some((l) => /^git\b.* rm /.test(l)), 'no git rm line');
  const commit = RETIRE_BASH.find((l) => /^git\b.* commit /.test(l));
  assert.ok(commit, 'no git commit line');
  assert.ok(commit.includes('-m "chore: retire knowledge migrated to the EKB" -- '), commit);
  assert.ok(!RETIRE_BASH.some((l) => /\bpush\b/.test(l)), 'a retirement line pushes');
});

test('section 9 checks the status and the branch before it commits (spec 11.3)', () => {
  assert.ok(RETIRE_BASH.some((l) => /^git\b.* status --porcelain /.test(l)), 'no status check line');
  assert.ok(RETIRE_BASH.some((l) => /^git\b.* branch --show-current$/.test(l)), 'no branch check line');
  assert.ok(RETIRE_BASH.some((l) => /^git\b.* symbolic-ref --quiet refs\/remotes\/origin\/HEAD$/.test(l)), 'no remote default line');
});

test('only tracked repository paths reach a git line; other files are copied before they are edited (final review I2)', () => {
  for (const l of RETIRE_BASH.filter((x) => /^git\b/.test(x))) {
    assert.ok(!/~\/|<data_dir>|\.claude\/projects/.test(l), l);
  }
  assert.ok(RETIRE.includes('Only paths inside the repository and tracked by git go in the `rm` and `commit` lines.'));
  assert.match(RETIRE, /whether removed or edited: copy to `<data_dir>\/retired\//);
});

test('the manifest records every disposition, so a second run stays a no-op (final review I3)', () => {
  const classify = /^Classify each candidate as (.*?)\. /m.exec(TEXT)?.[1];
  assert.ok(classify, 'no classification sentence');
  const dispositions = classify.split(/, (?:or )?| or /);
  assert.ok(dispositions.length >= 7, dispositions.join('|'));
  const manifest = /^\*\*The manifest\*\* .*$/m.exec(TEXT)?.[0] ?? '';
  for (const d of dispositions) assert.ok(manifest.includes(d), `the manifest paragraph does not name ${d}`);
  assert.match(TEXT, /An item whose source is in `retired` is done: no call\./);
  assert.match(TEXT, /never this run's results/);
});

test('every imported record that matches its source is marked agent-reviewed, not only flagged ones (owner Q2; live check C)', () => {
  const marks = /^- \*\*Review marks:\*\* .*$/m.exec(TEXT)?.[0] ?? '';
  assert.match(marks, /compare each record this run created or updated with its source/);
  assert.ok(!/flagged record/.test(marks), marks);
  assert.match(marks, /Never mark a risk the source called accepted/);
});

test('retirement can be undone and says how (spec 11.3)', () => {
  assert.ok(SPANS.includes('git revert <sha>'), 'no git revert span');
  assert.ok(RETIRE.includes('retired/<project id>/<YYYY-MM-DD>/'));
  assert.ok(RETIRE.includes('`! ekb uninstall --project`'));
});

test('the manifest example records a retirement (ruling 13)', () => {
  const m = jsonBlocks().find((b) => isObj(b) && 'items' in b) as Record<string, any>;
  assert.ok(m.retired.length > 0, 'retired is empty');
  assert.deepEqual(Object.keys(m.retired[0]), ['date', 'commit', 'copied_to', 'files']);
});

/** Section `n` of the skill, as text. */
const section = (n: number): string => new RegExp(`^## ${n}\\. [\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm').exec(TEXT)?.[0] ?? '';
const STRICT = section(7);
const NOT_STRICT = TEXT.replace(STRICT, '');

test('discovery reads capabilities.strict, and simple mode is the default (simple mode, task 3)', () => {
  assert.match(section(1), /`capabilities\.strict`/);
  assert.match(section(1), /simple mode, the default/);
});

test('the strict-only steps sit in section 7, and simple mode writes no gate, ship or review chores (simple mode, task 3)', () => {
  assert.match(STRICT, /^\*\*Strict mode only\.\*\*/m);
  assert.ok(!NOT_STRICT.includes('"gate"') && !NOT_STRICT.includes('"ship"'), 'a gate or ship marker outside section 7');
  assert.match(NOT_STRICT, /no `gate` or `ship` key/);
  assert.ok(!/`(?:mcp__ekb__)?ekb_review\(/.test(NOT_STRICT), 'a review-mark call outside section 7');
  assert.ok(!/^- \*\*Review marks:\*\*/m.test(NOT_STRICT), 'a review-mark step outside section 7');
  assert.ok(!NOT_STRICT.includes('awaiting the owner'), 'records awaiting the owner outside section 7');
  assert.match(STRICT, /awaiting the owner/);
});

test('a risk the source calls accepted is imported as accepted in simple mode, and stops at pending_acceptance in strict mode (owner Q3)', () => {
  assert.match(section(5), /In simple mode, finish with `transition_to: "accepted"`/);
  assert.match(STRICT, /stops at `pending_acceptance`/);
});

/** The accepted-risk bullet of section 5: the call sequence the skill prescribes for owner Q3. */
const Q3 = /^- \*\*Accepted risks\*\* .*$/m.exec(section(5))?.[0] ?? '';

test('the Q3 sequence the skill prescribes runs against a real database through the MCP tools and ends accepted (fix round 1, C-1)', async () => {
  assert.ok(Q3, 'no accepted-risk bullet in section 5');
  // The ext fields the skill puts on the risk (not those it forbids), and the statuses it walks, in the order it names them.
  const ext = Object.fromEntries([...Q3.split('Never set')[0]!.matchAll(/`ext\.([a-z_]+)`/g)].map((m) => [m[1]!, 'from the source']));
  const steps = [...Q3.matchAll(/`(?:transition_to: ")?(under_assessment|pending_acceptance|accepted)"?`/g)].map((m) => m[1]!);
  assert.deepEqual([...new Set(steps)], ['under_assessment', 'pending_acceptance', 'accepted']);
  const sb = sandbox({ strict: false });
  const client = new Client({ name: 'skill-q3', version: '0.0.0' });
  try {
    const cwd = sb.mkdir('proj');
    sb.gitInit(cwd);
    initProject(cwd, { name: 'q3', db: 'profile' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [MAIN], env: { ...process.env } as Record<string, string>, stderr: 'ignore',
    }));
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
      const r = await client.callTool({ name, arguments: { cwd, ...args } });
      assert.ok(!r.isError, `${name}: ${JSON.stringify(r.content)}`);
      return r.structuredContent as Record<string, any>;
    };
    const evidence = [{ kind: 'source', summary: 'Accepted 2025-03-01 by the owner: replay window is short (docs/kb/risks.md#r-7)' }];
    const created = await call('ekb_create', { scope: 'project', category: 'risk', title: 'Replay window on the webhook',
      summary: 'Accepted in the old notes', ext, evidence, source_key: 'src:docs/kb/risks.md#r-7|risk', legacy_ref: 'R-7' });
    let revision = created.revision as number;
    for (const to of [...new Set(steps)]) {
      revision = (await call('ekb_update', { ref: created.ref, expected_revision: revision, patch: {}, transition_to: to,
        reason: 'source: accepted 2025-03-01 by the owner' })).revision;
    }
    const got = await call('ekb_get', { ref: created.ref, full: true });
    const entry = got.entry ?? got;
    assert.equal(entry.status, 'accepted');
    assert.ok(JSON.stringify(entry.evidence).includes('Accepted 2025-03-01 by the owner'), JSON.stringify(entry.evidence));
  } finally {
    await client.close();
    sb.cleanup();
  }
});

test('an unknown mode is strict: only an explicit false is simple (fix round 1, I-1)', () => {
  const mode = /^ {2}- \*\*The mode:\*\* .*$/m.exec(section(1))?.[0] ?? '';
  assert.match(mode, /`capabilities\.strict`/);
  assert.match(mode, /only `false` is simple mode/i);
  assert.match(mode, /absent, null or unreadable.*strict mode/);
  assert.match(section(5), /accepting a risk \(except the one below, in simple mode only\)/);
});

test('retirement is always planned, with every reference to the old store found after the store list and before the plan (owner decision; fix round 1, I-2, I-3)', () => {
  assert.ok(!/no retirement/i.test(TEXT), 'a no-retirement option');
  const m = /^\*\*References to the old store\.\*\* .*$/m.exec(TEXT);
  assert.ok(m, 'no references paragraph');
  const refs = m[0];
  // Order: the store list (the classification in section 2) comes first, then the search, then the plan (section 3).
  const classify = TEXT.indexOf('Classify each candidate as ');
  const plan = TEXT.indexOf('## 3. Approval checkpoint');
  assert.ok(classify >= 0 && classify < m.index && m.index < plan, 'the reference search is not between the store list and the plan');
  assert.match(refs, /Grep tool/);
  assert.match(refs, /outside `\.git` and the store itself/);
  for (const w of ['scripts', 'tests', 'hooks', 'commands', 'imports', 'docs']) assert.ok(refs.includes(w), w);
  // The Grep tool skips git-ignored files: the usual ignored homes of a reference are read by explicit path.
  assert.match(refs, /skips git-ignored files/);
  for (const p of ['.claude/settings.local.json', '.claude/commands', '.claude/hooks', '.git/hooks']) assert.ok(refs.includes(`\`${p}\``), p);
  assert.match(section(3), /one line per reference: "rewire to the EKB" and how, or "keep, because \.\.\."/);
  assert.match(RETIRE, /rewir/);
});

test('retirement waits for the one approval and the clean read-back (fix round 1, I-3)', () => {
  const approve = TEXT.indexOf('Ask for explicit approval of this one plan');
  const retire = TEXT.indexOf('## 9. Retire the old store');
  assert.ok(approve > 0 && approve < retire, 'the approval does not come before section 9');
  // No retirement step (a removal or a rewiring edit) appears before section 9.
  assert.ok(!/git\b[^\n]* rm |Rewire first/.test(TEXT.slice(0, retire)), 'a retirement step before section 9');
  const when = /^\*\*When\.\*\* .*$/m.exec(RETIRE)?.[0] ?? '';
  assert.ok(RETIRE.indexOf(when) < RETIRE.indexOf('**Rewire first.**') && RETIRE.indexOf('**Rewire first.**') < RETIRE.indexOf('```bash'));
  assert.match(when, /Only after section 8 passed/);
  assert.match(when, /approved with the one plan/);
});

test('the policy section the skill writes survives init and gives way to the vault pointer (spec 10.4; Review Focus 5)', async () => {
  const policy = blockOf(TEXT);
  assert.ok(policy !== null, 'no policy section');
  assert.ok(policy.split('\n').length <= 12, `${policy.split('\n').length} lines`);
  const sb = sandbox();
  try {
    const proj = sb.mkdir('proj');
    sb.gitInit(proj);
    const md = path.join(proj, 'CLAUDE.md');
    const start = withBlock('# P\n', policy);
    fs.writeFileSync(md, start);
    const io = fakeIo({ cwd: sb.mkdir('work') });
    const run = async (...argv: string[]) => {
      const r = await cli(io, '--cwd', proj, ...argv);
      assert.equal(r.code, 0, `${argv.join(' ')}: ${r.stderr}`);
    };
    await run('init');
    assert.equal(fs.readFileSync(md, 'utf8'), start);
    await run('init');
    assert.equal(fs.readFileSync(md, 'utf8'), start);
    await run('uninstall', '--project', '--apply');
    assert.ok(blockOf(fs.readFileSync(md, 'utf8'))?.startsWith('## Project knowledge (exported from EKB)'));
    await run('init');
    assert.equal(fs.readFileSync(md, 'utf8'), '# P\n');
  } finally {
    sb.cleanup();
  }
});
