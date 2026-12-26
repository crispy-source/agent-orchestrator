import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const ORCH = join(import.meta.dirname, '../src/orch.ts');
const put = (file: string, text = `${file}\n`) => ({ write: { [file]: text } });
const ABC = [put('a'), put('b'), put('c')];
const OK = [{}, {}, {}];
const task = (id: string, dependsOn: string[] = [], extra = {}) =>
  ({ id, objective: `Create ${id}`, acceptance: [`file ${id} exists`], dependsOn, test: `test -f ${[...dependsOn, id].join(' -a -f ')}`, ...extra });
/** Three dependent tasks, deliberately declared in reverse order. */
const chain = (extra = {}) => ({ tasks: [task('c', ['b']), task('b', ['a']), task('a')], ...extra });

function setup(t: TestContext, spec: object, claude: object[], codex: object[] = OK) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), bin = join(dir, 'bin'), runs = join(dir, 'runs'), queues = join(runs, 'queues');
  mkdirSync(repo); mkdirSync(bin);
  for (const n of ['claude', 'codex']) symlinkSync(join(import.meta.dirname, 'fake-agent.mjs'), join(bin, n));
  writeFileSync(join(dir, 'claude.json'), JSON.stringify(claude));
  writeFileSync(join(dir, 'codex.json'), JSON.stringify(codex));
  writeFileSync(join(dir, 'queue.json'), JSON.stringify(spec));
  writeFileSync(join(repo, 'seed.txt'), 'seed\n');
  writeFileSync(join(repo, '.gitignore'), 'deps/\n');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a], { encoding: 'utf8' });
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Dev'); git(repo, 'config', 'user.email', 'dev@example.com'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: dir, ORCH_RUNS_DIR: runs };
  const start = (...args: string[]) => {
    const child = spawn(process.execPath, [ORCH, ...args], { env });
    let out = '';
    child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
    return { child, done: new Promise<{ code: number | null; out: string }>((r) => child.on('close', (code) => r({ code, out }))) };
  };
  const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const id = () => readdirSync(queues)[0];
  const queue = () => JSON.parse(readFileSync(join(queues, id(), 'queue.json'), 'utf8'));
  const runArgs = ['queue', 'run', '--repo', repo, join(dir, 'queue.json')];
  return {
    dir, repo, runs, queues, git, calls, id, queue, start, runArgs,
    names: () => calls().map((c) => c.name).join(' '),
    clone: () => join(queues, id(), 'repo'),
    run: () => start(...runArgs).done,
    resume: (...a: string[]) => start('queue', 'resume', id(), ...a).done,
    report: () => readFileSync(join(queues, id(), 'report.md'), 'utf8'),
    done: () => queue().tasks.filter((x: any) => x.done).map((x: any) => x.id).join(''),
    subjects: () => git(join(queues, id(), 'repo'), 'log', '--reverse', '--format=%s').trim().split('\n'),
    snapshot: () => [git(repo, 'rev-parse', 'HEAD'), git(repo, 'status', '--porcelain'), git(repo, 'for-each-ref'), git(repo, 'stash', 'list')].join('|'),
  };
}

test('three dependent tasks run in order, one checkpoint each; the source repository is untouched', async (t) => {
  const e = setup(t, chain(), ABC);
  const before = e.snapshot();
  const r = await e.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(e.names(), 'claude codex claude codex claude codex');
  assert.deepEqual(e.subjects(), ['init', 'feat: Create a', 'feat: Create b', 'feat: Create c']);
  assert.equal(e.git(e.clone(), 'log', '-1', '--format=%an <%ae>|%cn <%ce>').trim(), 'Dev <dev@example.com>|Dev <dev@example.com>');
  assert.equal(e.snapshot(), before);
  assert.ok(!existsSync(join(e.repo, 'a')));
  assert.equal(e.git(e.clone(), 'remote').trim(), '');
  assert.match(e.calls()[2].prompt, /Acceptance criteria:\n- file b exists/);
  assert.match(e.report(), /Sarcini finalizate: 3\/3[\s\S]*Apeluri la modele: 6\/18[\s\S]*git -C .* merge orch\//);
  assert.match((await e.resume()).out, /deja finalizată/);
});

test('uncommitted user changes are left alone, excluded from the clone and reported', async (t) => {
  const e = setup(t, { tasks: [task('a')] }, [put('a')]);
  writeFileSync(join(e.repo, 'seed.txt'), 'work in progress\n');
  writeFileSync(join(e.repo, 'a'), 'mine\n');
  const before = e.snapshot();
  assert.equal((await e.run()).code, 0);
  assert.equal(e.snapshot(), before);
  assert.equal(readFileSync(join(e.repo, 'a'), 'utf8'), 'mine\n');
  assert.equal(readFileSync(join(e.clone(), 'seed.txt'), 'utf8'), 'seed\n');
  assert.match(e.report(), /necomise/);
});

test('invalid queue files are refused before any clone or model call', async (t) => {
  for (const [spec, message] of [
    [{ tasks: [task('a', ['zz'])] }, /inexistentă: zz/],
    [{ tasks: [task('a', ['b']), task('b', ['a'])] }, /Ciclu/],
    [{ tasks: [task('a'), task('a')] }, /unice/],
    [{ tasks: [task('a', [], { requireApproval: true })] }, /necunoscute: requireApproval/],
    [{ tasks: [task('a')], limits: { maxCalls: 0 } }, /maxCalls/],
    [{ tasks: [task('a')], copy: ['../x'] }, /relative/],
  ] as const) {
    const e = setup(t, spec, []);
    const r = await e.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, message);
    assert.equal(e.calls().length, 0);
    assert.ok(!existsSync(e.queues));
  }
});

test('a usage limit stops the queue; resume does not repeat finished tasks', async (t) => {
  const e = setup(t, chain(), [put('a'), put('b'), put('c')], [{}, { error: "You've hit your usage limit" }, {}, {}]);
  assert.equal((await e.run()).code, 3);
  assert.equal(e.done(), 'a');
  assert.equal(e.names(), 'claude codex claude codex');
  assert.match(e.report(), /usage limit[\s\S]*queue resume/);
  assert.equal((await e.resume()).code, 0);
  assert.equal(e.names(), 'claude codex claude codex codex claude codex');
  assert.equal(e.subjects().length, 4);
});

test('SIGINT stops the queue and resume completes it; a second process is refused meanwhile', async (t) => {
  const e = setup(t, chain(), [put('a'), { ...put('b'), sleep: 60_000 }, put('b'), put('c')]);
  const { child, done } = e.start(...e.runArgs);
  while (e.calls().length < 3) await new Promise((r) => setTimeout(r, 50));
  assert.match((await e.resume()).out, /încă activă/);
  child.kill('SIGINT');
  assert.equal((await done).code, 130);
  assert.equal(e.queue().status, 'interrupted');
  assert.equal(e.done(), 'a');
  assert.equal((await e.resume()).code, 0);
  assert.equal(e.done(), 'abc');
});

test('a crash around a checkpoint is recovered without new calls or a second commit', async (t) => {
  const e = setup(t, { tasks: [task('a'), task('b', ['a'], { requiresApproval: true })] }, [put('a'), put('b')]);
  assert.equal((await e.run()).code, 3);
  const forget = () => {
    const q = e.queue();
    Object.assign(q.tasks[0], { done: false, sha: undefined });
    q.head = q.base;
    writeFileSync(join(e.queues, e.id(), 'queue.json'), JSON.stringify(q));
  };
  forget(); // committed, but the queue was not saved
  assert.equal((await e.resume()).code, 3);
  forget(); // reviewed, but not yet committed
  e.git(e.clone(), 'reset', '-q', 'HEAD^');
  assert.equal((await e.resume('--approve', 'b')).code, 0);
  assert.equal(e.names(), 'claude codex claude codex');
  assert.deepEqual(e.subjects(), ['init', 'feat: Create a', 'feat: Create b']);
});

test('a task that requires approval does not start without it', async (t) => {
  const e = setup(t, { tasks: [task('a'), task('b', ['a'], { requiresApproval: true })] }, [put('a'), put('b')]);
  const r = await e.run();
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /--approve b/);
  assert.equal((await e.resume()).code, 3);
  assert.equal((await e.resume('--approve', 'a')).code, 1);
  assert.equal(e.calls().length, 2);
  assert.equal((await e.resume('--approve', 'b')).code, 0);
});

test('a human decision pauses the queue until answered; orch resume cannot bypass the queue', async (t) => {
  const e = setup(t, { tasks: [task('a')] }, [{ question: 'A sau B?' }, put('a')]);
  assert.equal((await e.run()).code, 3);
  assert.match((await e.resume()).out, /A sau B/);
  assert.match((await e.start('resume', `${e.id()}-a`, '--answer', 'B').done).out, /aparține cozii/);
  assert.equal((await e.resume('--answer', 'B, sigur')).code, 0);
  assert.match(e.calls()[1].prompt, /B, sigur/);
});

test('a blocked task stops the queue; --retry keeps the old attempt in a stash', async (t) => {
  const e = setup(t, chain(), [put('a'), put('wrong'), put('wrong'), ...[put('b'), put('c')]]);
  assert.equal((await e.run()).code, 2);
  assert.equal(e.done(), 'a');
  assert.equal((await e.resume()).code, 2);
  assert.equal(e.calls().length, 4);
  const r = await e.resume('--retry');
  assert.equal(r.code, 0, r.out);
  assert.match(e.git(e.clone(), 'stash', 'list'), /blocked attempt/);
  assert.ok(!existsSync(join(e.clone(), 'wrong')));
});

test('the model call budget is enforced across tasks and can be raised on resume', async (t) => {
  const e = setup(t, chain({ limits: { maxCalls: 3 } }), ABC);
  const r = await e.run();
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /3 apeluri[\s\S]*--max-calls/);
  assert.equal(e.calls().length, 3);
  assert.equal((await e.resume()).code, 3);
  assert.equal(e.calls().length, 3);
  assert.equal((await e.resume('--max-calls', '6')).code, 0);
  assert.equal(e.calls().length, 6);
});

test('the total duration limit stops a running agent', async (t) => {
  const e = setup(t, { tasks: [task('a')], limits: { maxMinutes: 0.05 } }, [{ ...put('a'), sleep: 60_000 }, put('a')]);
  const r = await e.run();
  assert.equal(r.code, 3, r.out);
  assert.match(e.queue().reason, /Durata totală/);
  assert.equal((await e.resume()).code, 3);
  assert.equal(e.calls().length, 1);
  assert.equal((await e.resume('--max-minutes', '5')).code, 0);
});

test('listed ignored directories are copied into the clone', async (t) => {
  const e = setup(t, { copy: ['deps'], tasks: [task('a', [], { test: 'test -f a -a -f deps/lib' })] }, [put('a')]);
  mkdirSync(join(e.repo, 'deps'));
  writeFileSync(join(e.repo, 'deps/lib'), 'x');
  assert.equal((await e.run()).code, 0);
  assert.equal(e.git(e.clone(), 'ls-files', 'deps'), '');
});

test('manual changes in the clone are never committed or overwritten', async (t) => {
  const e = setup(t, { tasks: [task('a'), task('b', ['a'], { requiresApproval: true })] }, [put('a'), put('b')]);
  assert.equal((await e.run()).code, 3);
  writeFileSync(join(e.clone(), 'manual'), 'mine\n');
  const r = await e.resume('--approve', 'b');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /necomise înainte de b/);
  assert.equal(readFileSync(join(e.clone(), 'manual'), 'utf8'), 'mine\n');
  assert.equal(e.calls().length, 2);
});

test('commit subjects follow Conventional Commits and need a configured identity', async (t) => {
  const bad = setup(t, { tasks: [task('a', [], { commit: 'added stuff' })] }, []);
  assert.match((await bad.run()).out, /Conventional Commits/);
  const good = setup(t, { tasks: [task('a', [], { commit: 'fix(seed): create the missing file' })] }, [put('a')]);
  assert.equal((await good.run()).code, 0);
  assert.equal(good.subjects()[1], 'fix(seed): create the missing file');
  const anonymous = setup(t, { tasks: [task('a')] }, []);
  anonymous.git(anonymous.repo, 'config', '--unset', 'user.email');
  assert.match((await anonymous.run()).out, /user\.email/);
  assert.equal(anonymous.calls().length, 0);
  assert.ok(!existsSync(anonymous.queues));
});

test('secrets and temporary files are never committed; --retry redoes the task', async (t) => {
  const key = `ghp_${'a1'.repeat(18)}`;
  for (const [file, text] of [['.env', 'X=1\n'], ['debug.log', 'x\n'], ['config.js', `const t = '${key}';\n`]]) {
    const e = setup(t, { tasks: [task('a')] }, [{ write: { a: 'a\n', [file]: text } }, put('a')]);
    const r = await e.run();
    assert.equal(r.code, 2, r.out);
    assert.ok(r.out.includes(file) && !r.out.includes(key), r.out);
    assert.deepEqual(e.subjects(), ['init']);
    assert.equal((await e.resume()).code, 2);
    assert.equal((await e.resume('--retry')).code, 0);
    assert.equal(e.git(e.clone(), 'ls-files', file), '');
  }
});

test('the daily report lists finished tasks and whether their commits reached the source', async (t) => {
  const e = setup(t, { tasks: [task('a')] }, [put('a')]);
  assert.equal((await e.run()).code, 0);
  const report = async (...a: string[]) => (await e.start('queue', 'report', ...a).done).out;
  assert.match(await report(), /Sarcini finalizate: 1[\s\S]*feat: Create a \| nu \|/);
  e.git(e.repo, 'fetch', '-q', e.clone(), e.queue().branch);
  e.git(e.repo, 'merge', '-q', '--ff-only', 'FETCH_HEAD');
  assert.match(await report(), /feat: Create a \| da \|/);
  assert.match(await report('--date', '2000-01-01'), /Sarcini finalizate: 0/);
});

test('identity check reports the GitHub association without changing the configuration', async (t) => {
  const e = setup(t, { tasks: [task('a')] }, []);
  const config = () => readFileSync(join(e.repo, '.git/config'), 'utf8');
  const before = config();
  const check = async (emails: string) => {
    writeFileSync(join(e.dir, 'bin/gh'), `#!/bin/sh\n[ "$2" = user ] && echo '{"login":"dev","id":7}' && exit 0\n${emails}\n`, { mode: 0o755 });
    return (await e.start('queue', 'identity', '--repo', e.repo).done).out;
  };
  assert.match(await check(`echo '[{"email":"dev@example.com","verified":true},{"email":"other@example.com","verified":true}]'`), /CONFIRMAT/);
  assert.doesNotMatch(await check(`echo '[{"email":"other@example.com","verified":true}]'`), /other@/);
  assert.match(await check(`echo '[]'`), /NEASOCIAT/);
  assert.match(await check('exit 1'), /NEVERIFICAT/);
  assert.equal(config(), before);
});
