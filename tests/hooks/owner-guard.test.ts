import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { guardReason, segments } from '../../src/hooks/owner-guard.ts';
import { claudePaths } from '../../src/install/claude.ts';
import { sandbox, STRICT_CASES, strictCase } from '../helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const MAIN = path.join(ROOT, 'src', 'cli', 'main.ts');
const MAIN_JS = path.join(ROOT, 'src', 'cli', 'main.js');
const OTHER = os.tmpdir();
const SCRIPT = [MAIN, 'hook', 'pre-tool-use'];
const fwd = (p: string) => p.replace(/\\/g, '/');
const WIN = process.platform === 'win32';
// Every spawned hook reads a sandbox profile (strict), never the real one.
const SB = sandbox();
after(() => SB.cleanup());

function blocked(cases: (string | [string, string])[]): void {
  for (const c of cases) {
    const [command, cwd] = typeof c === 'string' ? [c, ROOT] : c;
    assert.equal(typeof guardReason(command, cwd), 'string', `should block: ${command} (cwd ${cwd})`);
  }
}
function allowed(cases: (string | [string, string])[]): void {
  for (const c of cases) {
    const [command, cwd] = typeof c === 'string' ? [c, ROOT] : c;
    assert.equal(guardReason(command, cwd), null, `should allow: ${command} (cwd ${cwd})`);
  }
}

test('the four owner commands are blocked in every plain spelling (owner decision 2026-12-08)', () => {
  blocked([
    'ekb review RISK-1', 'ekb review', 'ekb review --all-agent-reviewed', 'EKB REVIEW RISK-1', 'ekb --json review RISK-1',
    'ekb --cwd C:/x review RISK-1', 'ekb --cwd=C:/x review RISK-1', 'ekb -- review RISK-1', 'ekb 2>/dev/null review RISK-1',
    'ekb setup', 'ekb setup --apply --strict off', 'ekb uninstall', 'ekb uninstall --project --delete-data --apply',
    'ekb restore b.db --replace-live', 'ekb restore --replace-live b.db', 'ekb restore b.db --to x --REPLACE-LIVE',
    'ekb restore b.db --replace-live=1',
    // other spellings of the CLI
    'ekb.cmd review RISK-1', 'ekb.exe review RISK-1', 'ekb.ps1 review RISK-1', 'C:\\Users\\x\\AppData\\Roaming\\npm\\ekb.cmd review R',
    '/c/Users/x/AppData/Roaming/npm/ekb review R', './node_modules/.bin/ekb review R', '/usr/local/bin/ekb setup',
    `node ${MAIN} review RISK-1`, `node "${MAIN}" review RISK-1`, `node ${fwd(MAIN)} setup`, 'node src/cli/main.ts review R',
    'node src/cli/main.js review R', 'node dist/cli/main.js uninstall', 'tsx src/cli/main.ts review R',
    'node /x/node_modules/ekb/dist/cli/main.js review X', 'node /x/node_modules/ekb/dist/cli/main review X',
    'cd src/cli && node main.ts review R', 'cd src/cli && node ./main.js review R', './src/cli/main.ts review R',
    // wrappers and separators
    'npx ekb review R', 'npm exec ekb -- review R', 'X=1 ekb review R', 'env A=1 ekb review R', 'time ekb review R',
    'sudo ekb setup', 'echo done; ekb review R', 'ekb search x && ekb review R', 'false || ekb review R',
    'echo y | ekb review R', 'ekb search x\nekb review R', 'ekb review R &', '(ekb review R)', '{ ekb review R; }',
    'if ($?) { ekb review R }', '$r = ekb review R', '& ekb review R', '& node "x/src/cli/main.ts" review R',
    // shell strings and substitutions
    'bash -c "ekb review R"', "sh -c 'ekb setup --strict off'", 'cmd /c "ekb review R"', 'cmd /c ekb review R',
    'pwsh -c "ekb review R"', 'powershell -NoProfile -Command "& ekb review R"', 'eval "ekb review R"',
    'iex "ekb review R"', 'wsl ekb review R', 'bash -c "bash -c \'ekb review R\'"', 'echo $(ekb review R)',
    'X=$(ekb review R)', 'echo `ekb review R`', 'git commit -m "$(ekb review R)"', 'echo "`ekb review R`"',
    'cat <(ekb review R)', "Start-Process node -ArgumentList 'src/cli/main.ts','review','R'",
    'Start-Process node -ArgumentList "src/cli/main.ts review R"',
    // the CLI's own reading of --cwd and comments the shell runs (security review 2026-12-08)
    'ekb --cwd --help review R', 'ekb --cwd --version setup', 'ekb search x\r# ; ekb review R',
    // a feeder supplies the subcommand
    'echo review R | xargs ekb', 'echo review R | xargs node src/cli/main.ts', 'parallel ekb ::: review',
  ]);
});

test('every other subcommand is allowed, archive, gate, receipt, hook and unknown ones included (owner decision 2026-12-08)', () => {
  allowed([
    'ekb', 'ekb --version', 'ekb search foo', 'ekb get KI-1 --history', 'ekb health --json', 'ekb init', 'ekb migrate',
    'ekb component add api --glob "server/**"', 'ekb backup', 'ekb export --format md --to out', 'ekb browse',
    'ekb restore b.db --to copy.db', 'ekb archive LL-1 --reason old', 'ekb gate override PC-1 --suite unit --hours 1 --reason x',
    'ekb gate test --command "npm test"', 'ekb receipt check --session s --stage plan', 'ekb hook pre-tool-use',
    'ekb list', 'ekb frobnicate', 'echo KI-1 | xargs ekb get', `node ${MAIN} search foo`,
    // --help and --version only print
    'ekb uninstall --help 2>&1 | head -40', 'ekb review --help', 'ekb setup --version', 'ekb --cwd C:/x review --help',
    'ekb search foo # note', 'ls # list files',
  ]);
  assert.equal(typeof guardReason('ekb search x <# #> ; ekb review R', ROOT, 'ps'), 'string');
});

test('text that only mentions the CLI is allowed', () => {
  allowed([
    'git commit -m "feat(cli): ekb review command"', "git commit -m 'ekb review RISK-1'",
    "git commit -m \"$(cat <<'EOF'\nfeat: ekb review command\n\nRuns ekb review RISK-1.\nEOF\n)\"",
    'grep -rn "ekb review" docs', 'echo "run ekb review yourself"', 'grep -rn ekb src', "grep -n 'EKB' README.md",
    'git log --grep "ekb review"', "cat > notes.md <<'EOF'\nrun ekb review later\nEOF", 'node src/mcp/main.ts',
    'git add src/cli/main.ts src/cli/run.ts', 'cat src/cli/main.ts', `git -C ${ROOT} status`, 'ls C:/Users/x/repos/EKB',
    'cd C:/Users/x/repos/EKB && git status', 'EKB_HOME=C:/x/EKB npm test', 'rg ekb src', 'rg "ekb review" src',
  ]);
});

// Commands the old guard blocked in real sessions (transcripts 2026-12-04 to 2026-12-08), none an owner call.
test('commands the old guard blocked in real sessions are allowed (regression, owner decision 2026-12-08)', () => {
  const E = 'C:/Users/x/source/repos/EKB';
  for (const [c, mode] of [
    [`cd ${E}; grep -rn "in_progress" src migrations --include=*.ts --include=*.sql -l; grep -rn "in_progress" src --include=*.ts | head -5`, 'bash'],
    [`cd ${E}; grep -n "archive\\|resolve" src/cli/run.ts src/cli/commands/*.ts | head -40; grep -rn "STATUSES" src --include=*.ts | head -30`, 'bash'],
    [`cd ${E} && grep -n "front =" src/install/claude.ts | cat -A | cut -c1-200; grep -c $'\\r' src/install/claude.ts; file src/install/claude.ts`, 'bash'],
    [`cd ${E} && ls tests tests/* | head -80 && cat package.json | head -30 && git log --oneline -3`, 'bash'],
    [`cd ${E} && wc -l tests/hooks/owner-guard.test.ts && grep -n "shim\\|matchesGlob\\|bin/\\*\\|ek?\\|ek\\*" tests/hooks/owner-guard.test.ts | head -40`, 'bash'],
    [`wc -l "${E}/docs/superpowers/plans/2026-12-06-ekb-phase4c-integrate.md"; grep -n '^### \\|^## ' "${E}/docs/superpowers/plans/2026-12-06-ekb-phase4c-integrate.md"`, 'bash'],
    ["F=$(git ls-files docs/kb docs/archive | grep -v '\\.pdf$'); grep -nE 'risk-register' $F | cut -c1-220 | head -60", 'bash'],
    ['for d in docs/architecture docs/api; do git ls-files $d | while read f; do echo "$(wc -c <"$f") $f"; done; done', 'bash'],
    ['git ls-files docs/security | xargs grep -n -i -E "docs/kb/|handover|MEMORY\\.md" | head', 'bash'],
    ["cd ~; for f in .claude/settings.json .claude.json; do printf '%s: ' $f; head -c 4 $f | od -An -tx1; done; grep -c $'\\r' .claude/settings.json", 'bash'],
    [`cd ${E}; grep -rn "pre-tool-use" --include=*.json --include=*.ts . 2>/dev/null | grep -v node_modules | head -20`, 'bash'],
    [`cd ${E} && git status --short | head -20 && ls docs/superpowers/plans && wc -c docs/superpowers/plans/* && find src tests -type f | xargs wc -l`, 'bash'],
    [`cd /c/Users/x && node -e "const j=JSON.parse(require('fs').readFileSync('x.json','utf8'));console.log(j)"; ls -la .claude/ | grep -i -E "settings|ekb"; grep -n -i "ekb" .claude/CLAUDE.md | head`, 'bash'],
    ['cd ~/.claude/hooks && node handover-reminder.test.js && grep -n "ekb" handover-reminder.js | cut -c1-140', 'bash'],
    ['ls ~/.claude/skills 2>/dev/null | grep -i ekb; find ~/.claude/plugins -iname "*ekb-integrate*" 2>/dev/null | head', 'bash'],
    [`cd /c/x/app; for c in "client|Client|client/**" "docs|Docs|docs/**"; do IFS='|' read k n g <<<"$c"; ekb component add $k --name "$n" --glob "$g" --cwd "C:/x/app" >/dev/null && echo "added $k"; done`, 'bash'],
    ["node -e \"\nconst t=Date.now();\ntry{ vm.runInNewContext('new RegExp(src).test(text)',{src:'^(a+)+\\$'});}catch(e){}\"", 'bash'],
    ['Select-String -Path .superpowers/sdd/x/* -Pattern "Step 0|cmd /c" | Select-Object -First 20 | ForEach-Object { "$($_.Filename):$($_.LineNumber)" }', 'ps'],
    ['Get-ChildItem | ? { $_.Name }', 'ps'], ['Write-Output a <# b #> c', 'ps'], ['Write-Output „x“', 'ps'],
    ["echo $'a\\nb'", 'bash'], ['ls\rx', 'bash'], ['cd C:/x && ls tests/*', 'bash'], ['ls x/ek*.cmd', 'bash'],
  ] as const) {
    assert.equal(guardReason(c, ROOT, mode), null, `should allow (${mode}): ${c}`);
  }
});

test('segments splits at separators and records quoting and unresolvable characters (rule 1)', () => {
  assert.deepEqual(segments('git push origin main && echo "a b" | x; y'), [
    [{ text: 'git', quoted: false, unresolved: false }, { text: 'push', quoted: false, unresolved: false },
      { text: 'origin', quoted: false, unresolved: false }, { text: 'main', quoted: false, unresolved: false }],
    [{ text: 'echo', quoted: false, unresolved: false }, { text: 'a b', quoted: true, unresolved: false }],
    [{ text: 'x', quoted: false, unresolved: false }],
    [{ text: 'y', quoted: false, unresolved: false }],
  ]);
  assert.deepEqual(segments("a $X 'b$c' \"$d\" e*").at(0)!.map((w) => w.unresolved), [false, true, false, true, true]);
});

type Run = { status: number | null; stdout: string; stderr: string };
function hook(stdin: string): Run {
  const r = spawnSync(process.execPath, [...SCRIPT], { input: stdin, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const payload = (command: string, tool = 'Bash', cwd = ROOT) => JSON.stringify({
  session_id: 's1', transcript_path: path.join(OTHER, 't.jsonl'), cwd, permission_mode: 'default',
  hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command, description: 'x' }, tool_use_id: 'toolu_1',
});

test('the script blocks with exit 2 and the message, for Bash and PowerShell', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    const r = hook(payload('ekb review RISK-1', tool));
    assert.equal(r.status, 2, tool);
    assert.match(r.stderr, /Only the owner runs it/);
    assert.match(r.stderr, /use the Grep tool/);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /[^\x00-\x7f]/, 'ASCII only');
    assert.deepEqual(hook(payload('ekb search foo', tool)), { status: 0, stdout: '', stderr: '' });
  }
  const ps = hook(payload(`& node '${MAIN}' review RISK-1; if ($?) { ekb restore b.db --replace-live }`, 'PowerShell'));
  assert.equal(ps.status, 2);
});

test('the script fails closed on input it cannot read', () => {
  for (const stdin of ['', 'not json', '{}', 'null', '[]', '{"tool_input":{"command":42}}']) {
    const r = hook(stdin);
    assert.equal(r.status, 2, stdin);
    assert.match(r.stderr, /EKB guard: cannot read the hook input; blocked\./, stdin);
  }
});

test('the guard runs only when the user settings hold EKB deny rules, and fails closed (ruling S1)', () => {
  for (const c of STRICT_CASES) {
    const sb = strictCase(c);
    try {
      assert.equal(claudePaths().settings, path.join(sb.claude, 'settings.json'));
      for (const tool of ['Bash', 'PowerShell']) {
        const r = hook(payload('ekb review RISK-1', tool));
        if (c.strict) assert.equal(r.status, 2, `${c.name} ${tool}`);
        else assert.deepEqual(r, { status: 0, stdout: '', stderr: '' }, `${c.name} ${tool}`);
      }
      assert.equal(hook('not json').status, c.strict ? 2 : 0, c.name);
    } finally { sb.cleanup(); }
  }
  const sb = sandbox({ strict: false });
  try {
    assert.deepEqual(hook(payload('ekb review RISK-1')), { status: 0, stdout: '', stderr: '' }, 'sandbox strict: false');
  } finally { sb.cleanup(); }
});

test('the script decides without a project or a database (Review Focus 3)', () => {
  const dir = fs.mkdtempSync(path.join(OTHER, 'ekb-guard-'));
  try {
    assert.equal(hook(payload('ekb review RISK-1', 'Bash', dir)).status, 2);
    assert.deepEqual(hook(payload('ls', 'Bash', dir)), { status: 0, stdout: '', stderr: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a command too long to check quickly is denied quickly (fails closed)', () => {
  let t = Date.now();
  assert.match(guardReason('ekb '.repeat(20_000), ROOT) ?? '', /too long/);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  // Just under the cap, checking stays linear.
  t = Date.now();
  const near = 'ekb search x; '.repeat(1400);
  assert.equal(guardReason(near, ROOT), null);
  assert.equal(typeof guardReason('ekb search x; '.repeat(1400) + 'ekb review R', ROOT), 'string');
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test('shell strings nested past the depth cap are blocked (fails closed)', () => {
  const nest = (inner: string, n: number) => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `bash -c ${s.replace(/\\/g, '\\\\').replace(/ /g, '\\ ')}`;
    return s;
  };
  assert.equal(guardReason(nest('ls x', 4), ROOT), null);
  assert.equal(typeof guardReason(nest('ekb review RISK-1', 4), ROOT), 'string');
  assert.match(guardReason(nest('ls x', 10), ROOT) ?? '', /too deeply/);
});

test('the script denies when the guard throws (fails closed)', () => {
  const hooks = `import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/owner-guard.ts')) return { format: 'module', source: 'export function guardReason() { throw new Error("boom"); } export function segments() { return []; } export const GIT_VALUE_OPTIONS = new Set(); export const TOO_LONG = "x";', shortCircuit: true };
  return next(url, ctx);
} });`;
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, ...SCRIPT],
    { input: payload('ls'), encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /EKB guard: .*blocked/);
});

test('a ship.ts that fails to load does not turn a deny into exit 1 (final review I5)', () => {
  const hooks = `import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/ship.ts')) return { format: 'module', source: 'throw new Error("boom");', shortCircuit: true };
  return next(url, ctx);
} });`;
  const run = (command: string) => spawnSync(process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, ...SCRIPT], { input: payload(command), encoding: 'utf8' });
  const deny = run('ekb review RISK-1');
  assert.equal(deny.status, 2, deny.stderr);
  assert.match(deny.stderr, /Only the owner runs it/);
  assert.equal(run('ls').status, 0);
});

test('a command too long to check says so (final review M1)', () => {
  const r = hook(payload(`git commit -m "${'x'.repeat(20_001)}"`));
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'EKB guard: command too long to check; split it.\n');
});

/** `ekb hook <event>` spawned through the entry point, with a loader that throws for a URL ending in `failing`. */
function hookFailingToLoad(event: string, failing: string, stdin: string): Run {
  const hooks = `import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('${failing}')) throw new Error('simulated load failure');
  return next(url, ctx);
} });`;
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, MAIN, 'hook', event],
    { input: stdin, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('the entry point has no static import (spec 12: only the guard loads before the verdict)', () => {
  // Final review M2: a re-export loads its module too.
  const STATIC = /^\s*(import|export)\b.*\bfrom\s/m;
  assert.match("export { x } from './y.ts';", STATIC);
  assert.doesNotMatch(fs.readFileSync(MAIN, 'utf8'), STATIC);
  assert.doesNotMatch(fs.readFileSync(MAIN, 'utf8'), /^import\s/m);
});

test('a guard module that fails to load blocks and says why (spec 12, parked gap, final review M2)', () => {
  const r = hookFailingToLoad('pre-tool-use', '/owner-guard.ts', payload('ls'));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /EKB guard: could not load/);
  assert.match(r.stderr, /simulated load failure/);
});

test('hook with no event is a usage error naming (none) (final review M2)', () => {
  const r = spawnSync(process.execPath, [MAIN, 'hook'], { input: '{}', encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /unknown hook event: \(none\)/);
});

test('a session hook that fails to load exits 0 (R-13)', () => {
  const r = hookFailingToLoad('session-start', '/session-start.ts', JSON.stringify({ cwd: ROOT, source: 'startup' }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('an unknown hook event is a usage error, never a block', () => {
  const r = spawnSync(process.execPath, [MAIN, 'hook', 'nope'], { input: '{}', encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /usage: ekb hook session-start\|pre-tool-use\|post-tool-use\|subagent-start\|stop/);
});
