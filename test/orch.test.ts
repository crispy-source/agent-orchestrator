import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const ORCH = join(import.meta.dirname, '../src/orch.ts');
const GOOD = { write: { 'value.txt': 'good\n' } };
const BAD = { write: { 'value.txt': 'bad\n' } };
const bug = (severity = 'high', file = 'value.txt') => ({ severity, file, line: 1, problem: 'p', evidence: 'e', correction: 'FIX-ME' });

function setup(t: TestContext, claude: object[], codex: object[], testCommand = 'grep -q good value.txt') {
  const dir = mkdtempSync(join(tmpdir(), 'orch-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), bin = join(dir, 'bin'), runs = join(dir, 'runs');
  mkdirSync(repo); mkdirSync(bin);
  for (const n of ['claude', 'codex']) symlinkSync(join(import.meta.dirname, 'fake-agent.mjs'), join(bin, n));
  writeFileSync(join(dir, 'claude.json'), JSON.stringify(claude));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify(codex));
  writeFileSync(join(repo, 'value.txt'), 'initial\n');
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a], { encoding: 'utf8' });
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: dir, ORCH_RUNS_DIR: runs, ANTHROPIC_API_KEY: 'fake', OPENAI_API_KEY: 'fake' };
  const start = (args: string[], extra = {}) => {
    const child = spawn(process.execPath, [ORCH, ...args], { env: { ...env, ...extra } });
    let out = '';
    child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
    return { child, done: new Promise<{ code: number | null; out: string }>((r) => child.on('close', (code) => r({ code, out }))) };
  };
  const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return {
    repo, git, calls, start, runArgs: ['run', '--repo', repo, '--test', testCommand, 'TASK'],
    run: (extra = {}) => start(['run', '--repo', repo, '--test', testCommand, 'TASK'], extra).done,
    resume: (...a: string[]) => start(['resume', readdirSync(runs)[0], ...a]).done,
    state: () => JSON.parse(readFileSync(join(runs, readdirSync(runs)[0], 'state.json'), 'utf8')),
    report: () => readFileSync(join(runs, readdirSync(runs)[0], 'report.md'), 'utf8'),
  };
}
const names = (e: { calls: () => any[] }) => e.calls().map((c) => c.name).join(' ');

test('success: implement, test, review, report; nothing committed, no API keys passed', async (t) => {
  const e = setup(t, [GOOD], [{}]);
  const r = await e.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(e.state().status, 'ready_for_human');
  assert.equal(names(e), 'claude codex');
  assert.deepEqual(e.calls().flatMap((c) => c.leaked), []);
  assert.equal(e.git('rev-list', '--count', 'HEAD').trim(), '1');
  assert.match(e.report(), /Apeluri la modele: 2[\s\S]*22 \/ 8 \/ 8/);
});

test('failing tests go straight to a fix in the same session, without a review', async (t) => {
  const e = setup(t, [BAD, GOOD], [{}]);
  assert.equal((await e.run()).code, 0);
  assert.equal(names(e), 'claude claude codex');
  assert.ok(e.calls()[1].args.includes('--resume'));
  assert.equal(e.state().round, 1);
});

test('an actionable finding is sent to the implementer and re-reviewed', async (t) => {
  const e = setup(t, [GOOD, { write: { 'value.txt': 'good v2\n' } }], [{ findings: [bug()] }, {}]);
  assert.equal((await e.run()).code, 0);
  assert.equal(names(e), 'claude codex claude codex');
  assert.match(e.calls()[2].prompt, /FIX-ME/);
});

test('low severity and unknown files do not trigger corrections', async (t) => {
  const e = setup(t, [GOOD], [{ findings: [bug('low'), bug('high', 'missing.txt'), bug('high', '../../etc/passwd')] }]);
  assert.equal((await e.run()).code, 0);
  assert.equal(e.state().round, 0);
  assert.match(e.report(), /informativ/);
});

test('blocked after two correction rounds', async (t) => {
  const v = (n: number) => ({ write: { 'value.txt': `bad ${n}\n` } });
  const e = setup(t, [v(1), v(2), v(3), GOOD], [{}]);
  assert.equal((await e.run()).code, 2);
  assert.equal(names(e), 'claude claude claude');
  assert.match(e.state().reason, /după 2 runde/);
});

test('blocked early when a correction changes nothing', async (t) => {
  const e = setup(t, [BAD, BAD], []);
  assert.equal((await e.run()).code, 2);
  assert.equal(e.calls().length, 2);
});

test('usage limits pause the run; resume continues at the same step', async (t) => {
  const e = setup(t, [GOOD], [{ error: "You've hit your usage limit" }, {}]);
  assert.equal((await e.run()).code, 3);
  assert.equal(e.state().step, 'review');
  assert.equal((await e.resume()).code, 0);
  assert.equal(names(e), 'claude codex codex');
  assert.equal(e.state().interventions, 1);
});

test('a Claude session limit pauses; other agent errors fail', async (t) => {
  const limited = setup(t, [{ error: "You've hit your session limit" }], []);
  assert.equal((await limited.run()).code, 3);
  const broken = setup(t, [{ error: 'boom' }], []);
  assert.equal((await broken.run()).code, 1);
  assert.equal(broken.state().status, 'failed');
});

test('a needed decision pauses until it is answered', async (t) => {
  const e = setup(t, [{ question: 'A sau B?' }, GOOD], [{}]);
  assert.equal((await e.run()).code, 3);
  assert.match((await e.resume()).out, /A sau B/);
  assert.equal((await e.resume('--answer', 'B, sigur')).code, 0);
  assert.match(e.calls()[1].prompt, /B, sigur/);
});

test('SIGINT saves state, stops the agent, and resume completes', async (t) => {
  const e = setup(t, [{ ...BAD, sleep: 60_000 }, GOOD], [{}]);
  const { child, done } = e.start(e.runArgs);
  while (!e.calls().length) await new Promise((r) => setTimeout(r, 50));
  child.kill('SIGINT');
  assert.equal((await done).code, 130);
  assert.equal(e.state().status, 'interrupted');
  assert.equal((await e.resume()).code, 0);
});

test('refuses a dirty repository and API-key login before any model call', async (t) => {
  const e = setup(t, [GOOD], [{}]);
  assert.match((await e.run({ FAKE_AUTH: 'api_key' })).out, /costuri API/);
  writeFileSync(join(e.repo, 'dirty.txt'), 'x');
  assert.match((await e.run()).out, /necomise/);
  assert.equal(e.calls().length, 0);
});

test('stops if the reviewer changed the working tree', async (t) => {
  const e = setup(t, [GOOD], [{ write: { 'value.txt': 'good tampered\n' } }]);
  assert.equal((await e.run()).code, 1);
  assert.match(e.state().reason, /read-only/);
});

test('test sandbox: no network, hidden home, read-only .git and system; loopback works', async (t) => {
  const probe = `fail() { echo "LEAK $1"; exit 9; }
[ -e ${homedir()}/.codex ] && fail home; touch .git/x 2>/dev/null && fail git; touch /usr/x 2>/dev/null && fail usr
[ -n "$ANTHROPIC_API_KEY" ] && fail env; (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && fail net
node -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",()=>fetch("http://127.0.0.1:"+s.address().port).then(()=>process.exit(0),()=>process.exit(9)))' || fail loopback
grep -Eq 'good|initial' value.txt`;
  const e = setup(t, [GOOD], [{}], probe);
  const r = await e.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(e.state().baselinePassed, true);
});

const NOISY = 'grep -q good value.txt && exit 0; echo ROOT-CAUSE; seq 1 400; exit 1';

test('a truncated log is marked, and the implementer gets the full one, including an early error', async (t) => {
  const e = setup(t, [BAD, GOOD], [{}], NOISY);
  assert.equal((await e.run()).code, 0);
  for (const call of e.calls().slice(0, 2)) {
    const [, path] = call.prompt.match(/\[TRUNCATED: .*?: (\/.+?)\]\n/)!;
    assert.doesNotMatch(call.prompt, /ROOT-CAUSE\n/);
    assert.match(readFileSync(path, 'utf8'), /ROOT-CAUSE\n1\n/);
    assert.equal(call.args[call.args.indexOf('--add-dir') + 1], dirname(path));
  }
});

test('a short log is passed whole and opens no extra directory', async (t) => {
  const e = setup(t, [BAD, GOOD], [{}], 'grep -q good value.txt || { echo ROOT-CAUSE; exit 1; }');
  assert.equal((await e.run()).code, 0);
  assert.match(e.calls()[1].prompt, /ROOT-CAUSE/);
  assert.doesNotMatch(e.calls()[1].prompt, /TRUNCATED/);
  assert.ok(!e.calls()[1].args.includes('--add-dir'));
});

test('permissions: implementer has file tools only, reviewer is read-only, neither gets MCP servers', async (t) => {
  const e = setup(t, [GOOD], [{}]);
  assert.equal((await e.run()).code, 0);
  const [claude, codex] = e.calls().map((c) => c.args as string[]);
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after(claude, '--tools'), 'Read,Edit,Write,Glob,Grep');
  for (const flag of ['--restricted', '--strict-mcp-config']) assert.ok(claude.includes(flag), flag);
  assert.equal(after(codex, '--sandbox'), 'read-only');
  assert.ok(codex.includes('--ignore-user-config'));
  assert.doesNotMatch([...claude, ...codex].join(' '), /--mcp-config|mcp_servers|allowedTools/);
});
