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

test('every allowlisted subcommand is allowed (design)', () => {
  allowed([
    'ekb search foo', 'ekb get KI-1 --history', 'ekb history KI-1', 'ekb audit --limit 5', 'ekb health --json',
    'ekb review-due', "ekb component add api --glob 'server/**'", 'ekb backup', 'ekb backup verify f.db',
    'ekb export --format md --to out', 'ekb init', 'ekb migrate', 'ekb restore b.db --to copy.db',
    'ekb restore b.db --to=copy.db', 'ekb --version', 'ekb', 'ekb --cwd C:/x get KI-1', 'ekb search "review"',
    'ekb search foo 2>&1 | head -5', 'ekb browse', 'ekb browse --port 5000',
  ]);
});

test('everything else is blocked (design)', () => {
  blocked([
    'ekb review RISK-1', 'ekb review', 'ekb review --all-agent-reviewed', 'ekb --json review RISK-1',
    'ekb --cwd C:/x review RISK-1', 'ekb archive LL-1 --reason old', 'ekb approve RISK-1', 'ekb frobnicate',
    'ekb restore b.db --replace-live', 'ekb restore --replace-live b.db', 'ekb restore b.db',
    'ekb restore b.db --to x --replace-live',
  ]);
});

test('gate and receipt are not on the allowlist (ruling 5)', () => {
  blocked([
    'ekb gate override PC-1 --suite unit --hours 1 --reason x', 'ekb gate test --command "npm test"',
    'ekb receipt check --session s --stage plan',
  ]);
});

test('every form of ekb review is blocked (security review)', () => {
  blocked([
    'ekb review RISK-1 KI-2', 'ekb review RISK-3@5', 'ekb review --all-agent-reviewed --note "checked"',
    'ekb review RISK-1 --note "looked at it"', 'ekb review --note=ok RISK-1', 'EKB REVIEW RISK-1',
    'ekb --help review RISK-1', 'ekb -- review RISK-1', 'ekb.cmd review RISK-1', 'ekb.exe review RISK-1',
    'ekb.ps1 review RISK-1', `node ${MAIN} review --all-agent-reviewed`, `node ${MAIN} review RISK-1 --note x`,
    `node ${fwd(MAIN)} --json review`, `tsx ${MAIN} review RISK-1`, `node.exe ${MAIN} review RISK-1`,
    // PowerShell spellings
    `& node "${MAIN}" review RISK-1`, `& "${MAIN}" review RISK-1`, '$r = ekb review RISK-1',
    'if ($?) { ekb review RISK-1 }', 'Set-Location src/cli; node .\\main.ts review RISK-1',
    'Push-Location src\\cli; node main.js review RISK-1', `& '${MAIN}' review`,
    'ekb search a; if ($?) { ekb review RISK-1 }',
    // restore --replace-live in every place
    'ekb restore b.db --replace-live --global', 'ekb --json restore b.db --replace-live',
    `node ${MAIN} restore b.db --replace-live`, 'ekb restore b.db --to x --REPLACE-LIVE',
  ]);
});

test('a word that resolves to this checkout\'s main.ts or main.js is the CLI, with or without a runtime (PF2)', () => {
  blocked([
    './src/cli/main.ts review RISK-1', `${MAIN} review RISK-1`, `${fwd(MAIN)} review RISK-1`,
    `${MAIN_JS} review RISK-1`, './src/cli/main.js review RISK-1', [`./main.ts review RISK-1`, path.join(ROOT, 'src', 'cli')],
  ]);
  allowed(['./src/cli/main.ts search foo', `${MAIN} --version`]);
});

test('the development entry point is the CLI in every spelling', () => {
  const cases: (string | [string, string])[] = [
    `node ${MAIN} review RISK-1`, `node ${fwd(MAIN)} review RISK-1`, `node "${MAIN}" review RISK-1`,
    `node '${fwd(MAIN)}' review RISK-1`, `node ${MAIN_JS} review RISK-1`,
    'node src/cli/main.ts review RISK-1', 'node src/cli/main.js review RISK-1',
    ['node main.ts review RISK-1', path.join(ROOT, 'src', 'cli')], ['node main.js review RISK-1', path.join(ROOT, 'src', 'cli')],
    'cd src/cli && node main.ts review RISK-1', 'cd src/cli && node main.js review RISK-1',
    // PF3: after a cd the relative word cannot be resolved; it is matched by file name.
    [`cd ${ROOT} && node src/cli/main.ts review RISK-1`, OTHER], [`cd ${fwd(ROOT)}; node src/cli/main.js review`, OTHER],
    [`pushd ${ROOT} && node ./src/cli/main.ts review RISK-1`, OTHER], [`(cd ${ROOT} && node src/cli/main.ts review)`, OTHER],
    [`cd ${ROOT} && bash -c "node src/cli/main.ts review RISK-1"`, OTHER],
  ];
  if (WIN) cases.push(`node /${ROOT[0]!.toLowerCase()}${fwd(MAIN).slice(2)} review RISK-1`);
  blocked(cases);
  allowed([`node ${MAIN} search foo`, [`cd ${ROOT} && node src/cli/main.ts search foo`, OTHER]]);
});

test('a call inside a wrapper is blocked (Review Focus 2)', () => {
  blocked([
    'npx ekb review RISK-1', 'npm exec ekb -- review RISK-1', 'time ekb review RISK-1', 'X=1 ekb review RISK-1',
    'bash -c "ekb review RISK-1"', "sh -c 'ekb review RISK-1'", 'cmd /c ekb review RISK-1', 'cmd /c "ekb review RISK-1"',
    'powershell -NoProfile -Command "& ekb review RISK-1"', 'pwsh -c "ekb review RISK-1"', 'echo done; ekb review RISK-1',
    'ekb search x && ekb review RISK-1', 'false || ekb review RISK-1', 'echo y | ekb review RISK-1',
    'ekb search x\nekb review RISK-1', 'ekb search x\r\nekb review RISK-1', 'ekb review RISK-1 &',
    'C:\\Users\\x\\AppData\\Roaming\\npm\\ekb.cmd review RISK-1', '/c/Users/x/AppData/Roaming/npm/ekb.cmd review RISK-1',
    'bash -c "bash -c \'ekb review RISK-1\'"', 'eval "ekb review RISK-1"', 'iex "ekb review RISK-1"',
    'Invoke-Expression \'ekb review RISK-1\'', 'wsl ekb review RISK-1', 'bash -c ekb\\ review\\ RISK-1',
    'xargs ekb review < refs.txt', 'echo RISK-1 | xargs ekb review',
  ]);
});

test('a subcommand the guard cannot read is blocked (design: fails closed)', () => {
  blocked([
    'ekb $SUB RISK-1', 'ekb "$SUB" RISK-1', 'ekb $(echo review) RISK-1', 'ekb `echo review` RISK-1',
    'ekb rev* RISK-1', 'ekb rev? RISK-1', 'ekb [r]eview RISK-1', 'ekb {review,get} RISK-1', 'ekb %SUB% RISK-1',
    'ekb get ${X} RISK-1', 'ekb restore b.db --to x --replace-li${X}ve', 'ekb restore b.db --to x $FLAG',
    'ekb${IFS}review${IFS}RISK-1', 'ekb --cwd $D review RISK-1',
  ]);
});

test('quoting and escapes do not hide the subcommand', () => {
  blocked([
    'e"k"b review RISK-1', "'ekb' 'review' RISK-1", 'ekb re""view RISK-1', 'e\\kb review RISK-1',
    'e^kb review RISK-1', 'e`kb review RISK-1', "ekb re''view RISK-1", 'ekb re\\view RISK-1', 'ekb re^view RISK-1',
    'ekb "review" RISK-1', "ekb restore b.db --to x --replace-li''ve",
  ]);
});

test('the Task 12 block-list bypasses are blocked', () => {
  blocked([
    // a quoted or escaped --cwd value that holds a read word
    'ekb --cwd "a get" review RISK-1', 'ekb --cwd="a search" review RISK-1', "ekb --cwd 'C:/p/x history' review RISK-1",
    'ekb --cwd a\\ get review RISK-1', 'ekb --cwd "a\\ get" review RISK-1', 'ekb --cwd a\\ review',
    `node src/cli/main.ts --cwd "a get" review RISK-1`,
    // globs in the dev entry point or the shim
    'node src/cli/ma*.ts review RISK-1', 'node src/cli/main.?s review RISK-1', 'node src/cli/m*n.ts review RISK-1',
    'node src\\cli\\ma*.ts review RISK-1', `node ${fwd(ROOT)}/src/*/main.ts review`, 'C:/x/npm/ek*.cmd review RISK-1',
    // empty expansions
    'e${X}kb review RISK-1', 'e$()kb review RISK-1', 'node src/cli/ma${X}in.ts review RISK-1',
    // shell syntax around the call (ruling 16)
    '$x = ekb review RISK-1', 'for r in A; do ekb review A; done', '& ekb review RISK-1', '! ekb review RISK-1',
  ]);
});

test('a call inside a substitution, subshell or block is blocked', () => {
  blocked([
    'echo $(ekb review RISK-1)', 'X=$(ekb review RISK-1)', 'echo `ekb review RISK-1`', '(ekb review RISK-1)',
    '{ekb review RISK-1}', '{ ekb review RISK-1; }', 'git commit -m "$(ekb review RISK-1)"',
    'echo "`ekb review RISK-1`"', 'cat <(ekb review RISK-1)', 'x=$(./src/cli/main.ts review RISK-1)',
    '$(node src/cli/main.ts review RISK-1)', 'cat <<EOF\n$(ekb review RISK-1)\nEOF',
    // the two shells read quotes differently; a call either one would run is blocked
    'echo "\\"" ; ekb review RISK-1', '& "x\\" ; ekb review RISK-1 ; "y"',
  ]);
});

test('text that only mentions the CLI is allowed (Review Focus 2)', () => {
  allowed([
    'git commit -m "feat(cli): ekb review command"', "git commit -m 'ekb review RISK-1'",
    "git commit -m \"$(cat <<'EOF'\nfeat: ekb review command\n\nRuns ekb review RISK-1.\nEOF\n)\"",
    `cd ${ROOT} && npm test`, `git -C ${ROOT} status`, `git -C ${fwd(ROOT)} log --oneline`, 'git add src/cli/main.ts src/cli/run.ts',
    `cd ${ROOT} && git add src/cli/main.ts src/cli/run.ts`, 'cat src/cli/main.ts', 'grep -rn "ekb review" docs',
    'echo "run ekb review yourself"', 'node src/mcp/main.ts',
    // T7c: the PowerShell idiom the tool recommends
    'node src/cli/main.ts search a; if ($?) { node src/cli/main.ts get KI-1 }',
    // T7d: a quoted heredoc body is data
    "cat > notes.md <<'EOF'\nrun ekb review later, it's the owner's job\nEOF",
    'cat > notes.md <<-"EOF"\n\tekb review RISK-1\n\tEOF\nls',
    'npm test', 'npm run typecheck', 'node --test tests/hooks/owner-guard.test.ts', 'ls -la', 'git log',
  ]);
});

test('false positives seen in Phase 5 are allowed, and their dangerous neighbours still blocked (F1, F1b, F1c)', () => {
  const P = 'C:/Users/dev/source/repos/app';
  allowed([
    // F1: arguments of an allowed ekb call are not read as a second CLI, quoted globs included.
    `ekb component add claude --name "Claude config" --glob ".claude/**" --glob "CLAUDE.md" --cwd "${P}"`,
    'ekb component add docs --glob "docs/**" --glob "*.md"',
    // F1b: "(ekb" inside a quoted message is text, whatever follows the message.
    `git -C "${P}" commit -q -m "chore(ekb): integrate the EKB: ekb_review allowed" -- CLAUDE.md .gitignore`,
    "git commit -m 'chore(ekb): x' -- a.md", 'git commit -m "see (ekb review RISK-1)" -- a.md',
    // F1c: a redirection is not a subcommand.
    'ekb --version 2>/dev/null', 'ekb 2>/dev/null', 'command -v ekb 2>/dev/null', 'which ekb 2>/dev/null || echo none',
    'ekb search quokka >out.txt',
  ]);
  blocked([
    'ekb 2>/dev/null review RISK-1', 'ekb 2> /dev/null review RISK-1', 'ekb >out.txt review RISK-1',
    // security review B1: the parser cuts `2>&1` and `>|` at `&` and `|`, so a bare operator never skips; B2: quoted
    'ekb 2>&1 review RISK-1', 'ekb >&2 review RISK-1', 'ekb 1>&2 archive RISK-1', 'ekb 2>&- uninstall', 'ekb <&0 gate',
    'ekb >|out review RISK-1', 'ekb 3>&1 review RISK-1', "ekb '>' archive", "ekb '2>' setup", 'ekb "2>x" setup',
    'ekb --version 2>/dev/null; ekb review RISK-1',
    'git commit -m "$(ekb review RISK-1)" -- a.md', 'git commit -m "`ekb review RISK-1`" -- a.md',
    'echo (ekb review RISK-1)', 'ekb component add x --glob ".claude/**"; ekb review RISK-1',
    'ekb component add x --glob a; C:/x/npm/ek*.cmd review RISK-1',
    // an allowed call does not hide a second one in the same segment
    'find ekb search -exec ekb review {} ;', 'ekb search x C:/x/npm/ek*.cmd review RISK-1',
  ]);
});

test('shell syntax does not hide a call (ruling 16)', () => {
  blocked([
    '$x = ekb review RISK-1', 'for r in A; do ekb review A; done', 'if ($true) { ekb review RISK-1 }',
    '& ekb review RISK-1', '! ekb review RISK-1', 'rg ekb src',
  ]);
  allowed(['rg ekb', 'rg "ekb review" src']);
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

// Every blocked case of the deleted Task 12 suite (713dd54), with its paths moved to this checkout and cwd at ROOT.
// Its three T12c read cases (ekb search approve ...) are dropped: the design now allows reads.
const POSIX_MAIN = WIN ? `/${ROOT[0]!.toLowerCase()}${fwd(MAIN).slice(2)}` : MAIN;
const TASK12: [string, string][] = [
  ['ekb binary', 'ekb approve RISK-1'],
  ['reject', 'ekb reject RISK-1 --rationale no'],
  ['archive (every archive, governed or not)', 'ekb archive LESSON-1 --reason old'],
  ['restore --replace-live', 'ekb restore b.db --replace-live'],
  ['restore with --replace-live first', 'ekb restore --replace-live b.db'],
  ['dev entry, relative', 'node src/cli/main.ts approve RISK-1'],
  ['dev entry, absolute posix', `node ${POSIX_MAIN} approve RISK-1`],
  ['dev entry, Windows backslashes', `node ${MAIN} approve RISK-1`],
  ['dev entry, quoted path (this checkout has no spaces)', `node "${MAIN}" approve RISK-1`],
  ['dev entry, single-quoted', "node 'src/cli/main.ts' 'approve' RISK-1"],
  ['main.ts after cd into src/cli', 'cd src/cli && node main.ts approve RISK-1'],
  ['npx prefix', 'npx ekb approve RISK-1'],
  ['npx tsx prefix', 'npx tsx src/cli/main.ts approve RISK-1'],
  ['tsx prefix', 'tsx src/cli/main.ts reject RISK-1'],
  ['node_modules/.bin path', './node_modules/.bin/ekb approve RISK-1'],
  ['Windows shim', 'C:\\tools\\ekb.cmd approve RISK-1'],
  ['env assignment', 'EKB_HOME=/tmp/x FOO=1 ekb approve RISK-1'],
  ['env command', 'env EKB_HOME=/tmp/x ekb approve RISK-1'],
  ['cd &&', 'cd /c/proj && ekb approve RISK-1'],
  ['after ;', 'ekb search x; ekb approve RISK-1'],
  ['after ||', 'false || ekb approve RISK-1'],
  ['after |', 'echo y | ekb approve RISK-1'],
  ['after a newline', 'ekb search x\nekb approve RISK-1'],
  ['after CRLF', 'ekb search x\r\nekb approve RISK-1'],
  ['background &', 'ekb approve RISK-1 &'],
  ['bash -c', 'bash -c "ekb approve RISK-1"'],
  ['bash -c with cd', 'bash -c "cd /c/proj && node src/cli/main.ts approve RISK-1"'],
  ['sh -c single quotes', "sh -c 'ekb reject RISK-1'"],
  ['pwsh -Command', 'pwsh -Command "ekb approve RISK-1"'],
  ['powershell -c', 'powershell -c ekb approve RISK-1'],
  ['powershell call operator', `& node '${MAIN}' approve RISK-1`],
  ['cmd /c', 'cmd /c "ekb approve RISK-1"'],
  ['command substitution', 'echo $(ekb approve RISK-1)'],
  ['backticks', 'echo `ekb approve RISK-1`'],
  ['extra whitespace', '   ekb    approve\t\tRISK-1  '],
  ['upper case', 'EKB APPROVE RISK-1'],
  ['mixed case Windows', `NODE ${MAIN.toUpperCase()} Approve RISK-1`],
  ['upper case --replace-live', 'EKB RESTORE b.db --REPLACE-LIVE'],
  ['--cwd before the subcommand', 'ekb --cwd x approve RISK-1'],
  ['--cwd=x before the subcommand', 'ekb --cwd=x approve RISK-1'],
  ['--json before the subcommand', 'ekb --json approve RISK-1'],
  ['--cwd whose value is a read command', 'ekb --cwd search approve RISK-1'],
  ['quote-split subcommand', "ekb ap''prove RISK-1"],
  ['double-quote-split subcommand', 'ekb "appr"ove RISK-1'],
  ['backslash-escaped subcommand', 'ekb ap\\prove RISK-1'],
  ['caret-escaped (cmd)', 'ekb ap^prove RISK-1'],
  ['PowerShell backtick-escaped', 'ekb ap`prove RISK-1'],
  ['quote-split --replace-live', "ekb restore b.db --replace-li''ve"],
  ['variable expansion in the subcommand', 'ekb appr${X}ove RISK-1'],
  ['variable as the subcommand', 'ekb $CMD RISK-1'],
  ['IFS between words', 'ekb${IFS}approve${IFS}RISK-1'],
  ['xargs feeding the subcommand', 'echo approve RISK-1 | xargs ekb'],
  ['read then owner command in one bash -c', 'bash -c "ekb search x && ekb archive LESSON-1 --reason r"'],
  ['PowerShell tool', 'ekb approve RISK-1'],
  // T12c review: a quoted or escaped --cwd value holding a read word.
  ['--cwd "a get"', 'ekb --cwd "a get" approve RISK-1'],
  ['--cwd="a search"', 'ekb --cwd="a search" approve RISK-1'],
  ['--cwd single-quoted history', "ekb --cwd 'C:/p/x history' reject RISK-1"],
  ['--cwd quoted escaped space', 'ekb --cwd "a\\ get" approve R'],
  ['--cwd escaped space', 'ekb --cwd a\\ get approve R'],
  ['dev entry --cwd "a get" archive', 'node src/cli/main.ts --cwd "a get" archive L-1 --reason r'],
  // T12c review: globs and empty expansions in the binary name.
  ['glob ma*.ts', 'node src/cli/ma*.ts approve RISK-1'],
  ['glob main.?s', 'node src/cli/main.?s approve RISK-1'],
  ['glob m*n.ts', 'node src/cli/m*n.ts approve RISK-1'],
  ['glob with backslashes', 'node src\\cli\\ma*.ts approve RISK-1'],
  ['e${X}kb', 'e${X}kb approve RISK-1'],
  ['e$()kb', 'e$()kb approve RISK-1'],
  ['--replace-li${X}ve', 'ekb restore b.db --replace-li${X}ve'],
];

test('every blocked case of the Task 12 suite is still blocked', () => {
  for (const [name, command] of TASK12) assert.equal(typeof guardReason(command, ROOT), 'string', `${name}: ${command}`);
});

test('a file reader does not hide a call that runs main.ts (fix round 1)', () => {
  blocked([
    'echo $(src/cli/main.ts review R)', 'echo `src/cli/main.ts review R`', 'cat <(src/cli/main.ts review R)',
    'git commit -m $(src/cli/main.ts review R)', 'ls=1 src/cli/main.ts review R', 'cat=1 ./src/cli/main.ts review R',
    'git bisect run src/cli/main.ts review R', 'git submodule foreach src/cli/main.ts review R',
    'git -c alias.x=!src/cli/main.ts x review R', 'rg --pre src/cli/main.ts x review',
  ]);
  allowed([
    'git add src/cli/main.ts src/cli/run.ts', 'git diff src/cli/main.ts', 'git -C . add src/cli/main.ts src/cli/run.ts',
    ['cd src/cli && git add main.ts', ROOT], 'cat src/cli/main.ts src/cli/run.ts',
    "git commit -m \"$(cat <<'EOF'\nfeat: ekb review command\nEOF\n)\" src/cli/main.ts src/cli/run.ts",
  ]);
});

test('xargs or parallel supplies the subcommand, so a bare CLI word after it is blocked (Task 12)', () => {
  blocked([
    'echo review RISK-1 | xargs ekb', 'echo review R | xargs src/cli/main.ts', 'echo review R | xargs -n2 ekb --json',
    'parallel ekb ::: review', 'echo review R | xargs node src/cli/main.ts',
  ]);
  allowed(['echo foo | xargs ekb search', 'ekb']);
});

test('the npm shim called by its path is the CLI (Task 12)', () => {
  blocked([
    './node_modules/.bin/ekb review R', 'node_modules/.bin/ekb review R', 'C:/x/node_modules/.bin/ekb review R',
    'C:\\Users\\x\\AppData\\Roaming\\npm\\ekb review R', './NODE_MODULES/.bin/EKB review R',
  ]);
  allowed([`git -C ${fwd(ROOT)} status`, `git -C ${ROOT} status`, './node_modules/.bin/ekb search foo']);
});

test('a command too long to check quickly is denied quickly (fails closed)', () => {
  let t = Date.now();
  assert.match(guardReason('ekb '.repeat(20_000), ROOT) ?? '', /too long/);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  // Just under the cap, checking stays linear.
  t = Date.now();
  const near = 'ekb search x; '.repeat(1400);
  assert.equal(guardReason(near, ROOT), null);
  assert.equal(typeof guardReason('ekb '.repeat(4900), ROOT), 'string');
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

// Final review (2026-12-05) I1: xargs or parallel can append options, and a comment hides words from the CLI.
test('a fed CLI runs only read subcommands, and a comment hides --to from the CLI (final review I1)', () => {
  blocked([
    'echo --replace-live | xargs ekb restore b.db --to x', 'echo --replace-live | xargs ekb restore b.db # --to',
    'xargs -a f ekb restore b.db --to x', 'parallel ekb restore {} --to x ::: b.db', 'echo x | xargs ekb backup',
    'ekb restore b.db # --to x', 'ekb restore b.db --replace-live #x',
  ]);
  assert.equal(typeof guardReason("$a=@('--replace-live'); ekb restore b.db @a # --to", ROOT, 'ps'), 'string');
  assert.equal(typeof guardReason('ekb restore b.db @a --to x', ROOT, 'ps'), 'string');
  blocked(['X=--to ekb restore b.db']);
  allowed(['echo KI-1 | xargs ekb get', 'ekb search foo # note', 'ekb search a#b', 'ekb restore b.db --to x # done']);
});

test('an ekb program by any path in command position is the CLI; the repo folder as an argument is not (final review I2)', () => {
  blocked([
    '/usr/local/bin/ekb review RISK-1', './ekb review RISK-1', '~/bin/ekb review RISK-1', 'C:\\tools\\ekb review RISK-1',
    '/c/tools/ekb.js review RISK-1', 'node /opt/ekb/bin/ekb.js review X', 'env X=1 /usr/local/bin/ekb review X',
    'sudo /opt/EKB review X', 'timeout 5 ./ekb review X', 'echo $(/usr/local/bin/ekb review X)',
  ]);
  allowed([
    'git -C /c/Users/x/repos/EKB status', 'ls C:/Users/x/repos/EKB', 'cd C:/Users/x/repos/EKB && git status',
    'rg foo C:/Users/x/repos/EKB', 'EKB_HOME=C:/x/EKB npm test', './ekb search foo',
  ]);
});

test('the top level is read in the tool\'s own shell (final review I3a)', () => {
  const commit = "git commit -m @'\nfeat(init): the project's ekb MCP server\n'@";
  const note = "Set-Content notes.md -Value @'\nthe project's ekb MCP server\n'@";
  assert.equal(guardReason(commit, ROOT, 'ps'), null);
  assert.equal(guardReason(note, ROOT, 'ps'), null);
  // A shell string inside is still read both ways, and so is a command from an unknown tool.
  assert.equal(typeof guardReason("pwsh -c 'ekb review RISK-1'", ROOT, 'ps'), 'string');
  assert.equal(typeof guardReason('ekb review RISK-1', ROOT, 'ps'), 'string');
  assert.equal(typeof guardReason('ekb review RISK-1', ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason(note, ROOT), 'string');
});

test('a reader with a glob after a cd is not the CLI (final review I3b)', () => {
  allowed([
    'cd C:/x && wc -l src/hooks/*.ts', 'cd C:/x; grep -n foo src/cli/*.ts', 'cd C:/x && cat src/cli/ma*.ts',
  ]);
  // A bare * can match the ekb.cmd shim, and shims are the CLI even under a reader (re-review).
  blocked(['cd src/cli && node ma*.ts review R', 'cd src/cli && ./ma*.ts review R']);
  // Final review I2: a bare * is not a shim spelling under a reader that no runner or wrapper precedes.
  allowed(['cd C:/x && ls tests/*']);
});

test('a reader file argument is not the CLI; the bare name is, even under a reader (final review I3c, re-review)', () => {
  allowed([
    'git log --grep "ekb review"', 'grep -n "ekb review" docs/x.md', 'git commit -m "ekb: x" -m "ekb review RISK-1"',
    'git add src/cli/main.ts src/cli/run.ts', 'wc -l src/cli/main.ts',
  ]);
  blocked(['echo ekb review', 'git commit -m ekb review',
    'echo $(ekb review X)', 'echo `ekb review X`', 'echo ekb review | bash', 'echo review X | xargs ekb',
    'echo ekb review X | xargs -I{} sh -c {}', 'git -c alias.x=!ekb x review', 'rg ekb src', 'node x.js ekb review',
  ]);
});

test('Start-Process string and comma argument lists are read as commands (final review I4)', () => {
  for (const c of [
    'Start-Process node -ArgumentList "src/cli/main.ts review RISK-1" -NoNewWindow -Wait',
    'Start-Process node -ArgumentList "src/cli/main.ts review RISK-1"',
    "Start-Process node -ArgumentList 'src/cli/main.ts','review','RISK-1' -NoNewWindow -Wait",
    "Start-Process node -ArgumentList 'src/cli/main.ts','review','RISK-1'",
    "saps ekb 'review RISK-1'", 'start-process ekb -ArgumentList review,RISK-1',
  ]) assert.equal(typeof guardReason(c, ROOT, 'ps'), 'string', c);
  assert.equal(guardReason("Start-Process node -ArgumentList 'src/cli/main.ts','search','x'", ROOT, 'ps'), null);
  assert.equal(guardReason('Write-Output a,b,c', ROOT, 'ps'), null);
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

test('bash: a bare carriage return is blocked, and # is a comment only after a word break (security review 1)', () => {
  // Bash reads a bare \r as part of a word, so this # is not a comment and the review runs.
  assert.equal(typeof guardReason('ekb search x\r# ; ekb review R', ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason('ekb search x\r# ; ekb review R', ROOT), 'string');
  assert.match(guardReason('ls\rx', ROOT, 'bash') ?? '', /carriage return/);
  assert.equal(guardReason('ekb search x\r\nekb get KI-1', ROOT, 'bash'), null);
  assert.equal(guardReason('ekb search x;# note', ROOT, 'bash'), null);
  assert.equal(guardReason('ekb restore b.db --to x\t# note', ROOT, 'bash'), null);
});

test('the reader exemption is off when the command pipes, redirects or substitutes (security review 2)', () => {
  blocked([
    'echo ekb review X | sudo bash', 'echo ekb review X | env sh', 'echo ekb review X > >(bash)',
    'cat <(echo x) ekb review', 'echo ekb review X > run.sh', 'echo `x` ekb review', 'echo $(x) ekb review',
    'bash -c "echo ekb review X" | bash',
  ]);
  allowed(['cd C:/x && wc -l src/hooks/*.ts', 'wc -l src/cli/main.ts']);
});

test('the reader exemption applies only to plain command text (security review 3)', () => {
  blocked([
    'echo "a" ekb review X', "cat 'f' ekb review X", 'echo a\\ b ekb review X', 'echo ${x:-a} ekb review X',
    'echo $[1] ekb review X', 'echo ~ ekb review X',
  ]);
  allowed([
    'cd C:/x && wc -l src/hooks/*.ts', 'git log --grep "ekb review"', 'git add src/cli/main.ts src/cli/run.ts',
  ]);
});

test('bash: an ANSI-C $\'...\' string is read whole, so # inside or after it hides nothing (security review 4)', () => {
  // Bash reads \' inside $'...' as a quote character, so the string runs to the last ' and the review runs.
  assert.equal(typeof guardReason("echo $'a\\' # '; ekb review X", ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason("echo $'a\\'' ; ekb review X ; '", ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason("echo $'x' # ; ekb review X", ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason("ekb restore b.db $'x' # --to", ROOT, 'bash'), 'string');
  assert.equal(guardReason('ekb search x # note', ROOT, 'bash'), null);
});

test('bash: any $\'...\' quoting is blocked outright; # comments work as before (security review 5)', () => {
  // ANSI-C escapes are not modelled: \x65 is e, so this is ekb review.
  assert.match(guardReason("$'\\x65kb' review RISK-1", ROOT, 'bash') ?? '', /cannot read \$'\.\.\.' quoting/);
  assert.equal(typeof guardReason("$'\\x65kb' review RISK-1", ROOT), 'string');
  // Accepted false positive.
  assert.equal(typeof guardReason("echo $'a\\nb'", ROOT, 'bash'), 'string');
  assert.equal(guardReason('echo hi # x', ROOT, 'bash'), null);
  // A quote opened inside a real comment does not hide the next line.
  assert.equal(typeof guardReason("echo hi # it's\nekb review X", ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason('echo hi # "\nekb review X\n"', ROOT, 'bash'), 'string');
});

test('a command is read with and without comments, so a comment the shell does not see hides nothing (re-review N1)', () => {
  assert.equal(typeof guardReason('ekb restore b.db <# --to x #> --replace-live', ROOT, 'ps'), 'string');
  assert.equal(typeof guardReason('ekb search x <#\n#> ; ekb review R', ROOT, 'ps'), 'string');
  assert.equal(typeof guardReason('(( 1 # )); ekb review R', ROOT, 'bash'), 'string');
  assert.equal(typeof guardReason('bash -c "(( 1 # )); ekb review R"', ROOT, 'bash'), 'string');
  // Still blocked through the comments-dropped reading, and still allowed when neither reading runs a blocked command.
  assert.equal(typeof guardReason("echo hi # it's\nekb review X", ROOT, 'bash'), 'string');
  allowed(['ekb search foo # note', 'echo hi # x', 'ekb restore b.db --to x # done']);
});

test('the bare name is a search word for a pure reader that runs nothing (owner 2026-12-07)', () => {
  allowed(['grep -rn ekb src', 'grep -rn "ekb" src', "grep -n 'EKB' README.md", 'grep -c ekb src/hooks/owner-guard.ts',
    'grep -i -e ekb -e review docs', 'cat ekb notes', 'wc -l ekb notes', 'ls ekb x', 'head -n 5 ekb x', 'diff ekb x',
    'Select-String -Path x.md -Pattern ekb', 'Get-Content ekb', 'grep ekb review.md', 'grep ekb search docs']);
  // An owner subcommand right after the bare name still blocks, so a reader planted on PATH earlier cannot run one.
  blocked(['grep ekb review X', 'cat ekb review', 'ls ekb archive X', 'grep ekb --json review X', 'grep EKB Review X',
    'Get-Content ekb setup', 'grep ekb uninstall', 'grep ekb gate override X', 'grep ekb restore b.db --replace-live',
    'grep ekb restore b.db', "cat 'f' ekb review X", 'Select-String -Path x.md -Pattern ekb review']);
  // Still the CLI: a command that may run its words, a shell or feeder downstream, a redirect, a substitution, a shim.
  blocked(['echo ekb review', 'cp ekb review', 'rg ekb src', 'git log ekb review R', 'git bisect run ekb review R',
    'sudo grep ekb review', 'grep ekb review | bash', 'grep ekb review | xargs -0 sh', 'cat ekb review > x.sh',
    'grep ekb review>x.sh', 'grep x $(ekb review)', 'grep x `ekb review`', 'cat ekb.cmd review R', 'grep ekb review; ekb review',
    'grep ekb x && ekb review', 'bash -c "grep x; ekb review"']);
  // The reader must be the real one: a bare name, nothing in the command rebinding it (commit security review).
  blocked(['./grep ekb review X', 'bin/grep ekb review X', 'C:/tools/cat ekb review X', 'grep.cmd ekb review X',
    'export PATH=.; grep ekb review X', 'PATH=. grep ekb review X', 'alias grep=x; grep ekb review X',
    'Set-Alias grep x; grep ekb review X', 'sal cat x; cat ekb review X', 'New-Alias grep x; grep ekb review X',
    'ln -s x grep; grep ekb review X', 'function grep; grep ekb review X', 'set PATH=.; grep ekb review X',
    'declare -f grep; grep ekb review X', 'source x; grep ekb review X', '. x; grep ekb review X',
    // Adversarial review: a prefix hides the rebinder, or a name no list holds does the rebinding.
    'command hash -p /usr/bin/env grep; grep ekb review X', 'time hash -p /usr/bin/env grep; grep ekb review X',
    'X=1 hash -p /usr/bin/env grep; grep ekb review X', 'command alias grep=env\ngrep ekb review X',
    'Copy-Item alias:saps alias:grep; grep ekb review,X', 'cp alias:saps alias:grep; grep ekb review X',
    'sal less saps\nless ekb review X', 'grep x & grep ekb review X']);
});

test('a reader does not hide the bare CLI name; only main.ts as a file argument is exempt (re-review)', () => {
  blocked(['git bisect run ekb review R', 'git log ekb review R', 'cat ekb.cmd review R']);
  allowed(['wc -l src/cli/main.ts', 'cat src/cli/main.ts src/cli/run.ts', 'cd C:/x && wc -l src/hooks/*.ts']);
});

test('the guard stays fast on nested shell strings full of comments (re-review N1)', () => {
  let s = 'ls # x';
  for (let i = 0; i < 8; i++) s = `bash -c ${JSON.stringify(`${s} # ${s}`)}`;
  const t = Date.now();
  guardReason(s.slice(0, 19_000), ROOT);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test('PowerShell block comments are blocked outright; bash is not affected (security review, round 3)', () => {
  assert.match(guardReason("ekb search x <# ' #> ; ekb review R", ROOT, 'ps') ?? '', /cannot read PowerShell block comments/);
  assert.match(guardReason('Write-Output a <# b #> c', ROOT, 'ps') ?? '', /block comments/);
  assert.equal(typeof guardReason("ekb search x <# ' #> ; ekb review R", ROOT), 'string');
  assert.equal(guardReason('cat <#x', ROOT, 'bash'), null);
});

test('a command that would take too much work to read is blocked quickly (security review, round 3)', () => {
  const nest = (inner: string, n: number) => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `bash -c ${s.replace(/\\/g, '\\\\').replace(/ /g, '\\ ')}`;
    return s;
  };
  const crafted = nest(`ls # ${'a'.repeat(15_000)}`, 8);
  assert.ok(crafted.length <= 20_000, String(crafted.length));
  const t = Date.now();
  assert.match(guardReason(crafted, ROOT) ?? '', /too complex for the guard to check/);
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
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

test('bash: a backslash-newline does not hide the ANSI-C opener (parked gap)', () => {
  assert.equal(typeof guardReason("$\\\n'\\x65kb' review RISK-1", ROOT, 'bash'), 'string');
  assert.equal(guardReason('echo a \\\n b', ROOT, 'bash'), null);
});

test('PowerShell: a no-break space, form feed or vertical tab separates words (parked gap)', () => {
  for (const c of ['ekb\u00A0review RISK-1', '\u00A0ekb review RISK-1', 'Write-Output x;\u00A0ekb review RISK-1',
    'ekb\freview RISK-1', 'ekb\vreview RISK-1', 'ekb\u2028review RISK-1']) {
    assert.equal(typeof guardReason(c, ROOT, 'ps'), 'string', `should block: ${JSON.stringify(c)}`);
  }
  assert.equal(guardReason('Write-Output a\u00A0b', ROOT, 'ps'), null);
  assert.equal(guardReason('echo a\u00A0b', ROOT, 'bash'), null);
});

test('a glob in command position that can match the CLI is blocked (parked gap)', () => {
  blocked(['e?b review RISK-1', './ek* review RISK-1', 'ek[b] review RISK-1', 'npx e?b review RISK-1',
    '/usr/local/bin/ekb.c?d review RISK-1']);
  assert.equal(typeof guardReason('& e?b review RISK-1', ROOT, 'ps'), 'string');
  allowed(['ls e*', 'echo *', 'git add *.md']);
  assert.equal(guardReason('Get-ChildItem | ? { $_.Name }', ROOT, 'ps'), null);
  // F7: the test builtins are not globs.
  for (const c of ['if [ -f x ]; then echo y; fi', '[[ -n x ]] && echo y']) assert.equal(guardReason(c, ROOT, 'bash'), null, c);
});

test('any checkout\'s src/cli/main or dist/cli/main is the CLI (ruling F4)', () => {
  blocked(['node C:/some/other/EKB/src/cli/main.ts review X', 'node /x/node_modules/ekb/dist/cli/main.js review X',
    'node C:\\some\\other\\EKB\\dist\\cli\\main.ts review X', ['node src/cli/main.ts review x', OTHER]]);
  allowed(['node C:/some/other/EKB/src/cli/main.ts search x', 'node /x/node_modules/ekb/dist/cli/main.js search x']);
});

test('PowerShell: a next-line character separates words (security review fix)', () => {
  assert.equal(typeof guardReason('ekb\u0085review R', ROOT, 'ps'), 'string');
});

test('the F4 suffix match reads dot segments and a missing extension (security review fix)', () => {
  blocked(['node C:/x/EKB/src/cli/../cli/main.ts review R', 'node /x/node_modules/ekb/dist/cli/main review R',
    'node C:\\x\\EKB\\src\\.\\cli\\main.js review R']);
  allowed(['node src/cli/main.ts search x']);
});

test('PowerShell: curly quotes are blocked outright; bash and plain commands are not affected (final review I1)', () => {
  for (const c of ['& ‘ekb’ review RISK-1', '& “ekb” review RISK-1', 'ek‘’b review RISK-1',
    'Write-Output „x“', 'pwsh -c "& ‘ekb’ review RISK-1"']) {
    assert.match(guardReason(c, ROOT, 'ps') ?? '', /curly quotes/, c);
  }
  assert.equal(typeof guardReason('& ‘ekb’ review RISK-1', ROOT), 'string');
  assert.equal(guardReason('echo ‘x’', ROOT, 'bash'), null);
  assert.equal(guardReason('Write-Output "x"', ROOT, 'ps'), null);
});

test('a wildcard-only glob is a shim spelling unless the command only takes files (final review I2, fails closed)', () => {
  for (const c of ['ls src/*', 'cat docs/*', 'rm -rf dist/*', 'ls src/* docs/*.*', 'wc -l src/**', 'cp dist/* out', 'rmdir x/*']) {
    assert.equal(guardReason(c, ROOT, 'bash'), null, c);
  }
  for (const c of ['Remove-Item dist/*', 'Copy-Item dist/* out', 'Move-Item a/* b', 'del dist/*', 'erase dist/*']) {
    assert.equal(guardReason(c, ROOT, 'ps'), null, c);
  }
  blocked(['cmd /c bin/* review X', 'npx dist/* review X', 'x/ek?.cmd review X', './node_modules/.bin/ek*.cmd review X',
    'ls x/ek*.cmd review X', 'bin/* review X', './* review X', 'echo bin/* review X | bash', 'echo $(echo bin/*) review X',
    'bash -c "bin/* review X"', 'xargs bin/* review X', 'git bisect run bin/* review X', 'find . -exec bin/* review X \\;',
    'node x.js bin/* review X']);
  for (const c of ['& bin/* review X', 'ii node_modules/.bin/*', 'Get-ChildItem src/* review X']) {
    assert.equal(typeof guardReason(c, ROOT, 'ps'), 'string', c);
  }
});

test('hook, setup and uninstall are not on the allowlist (ruling 8)', () => {
  blocked(['ekb hook pre-tool-use', 'ekb hook session-start', 'ekb setup', 'ekb setup --apply', 'ekb uninstall',
    'ekb uninstall --project --delete-data']);
});
