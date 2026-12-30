import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { interrupt } from './agents.ts';
import { author, forbidden, githubAssociation, isConventional, type Author } from './gitpolicy.ts';
import { drive, git, isActionable, load, newRun, preflight, RUNS, treeHash, type State } from './orch.ts';

const QUEUES = join(RUNS, 'queues');
const EXIT = { done: 0, failed: 1, blocked: 2, paused: 3, interrupted: 130, running: 1 };
/** Checkpoints are local: no user hooks or signing. The author is the user's configured identity. */
const COMMIT = ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

type Task = { id: string; objective: string; acceptance: string[]; dependsOn: string[]; requiresApproval: boolean; test: string; commit: string };
type Item = Task & { done: boolean; approved: boolean; runs: string[]; sha?: string; doneAt?: string };
type Limits = { maxCalls: number; maxMinutes: number };
type Queue = {
  id: string; source: string; repo: string; branch: string; base: string; head: string; pid: number; createdAt: string;
  status: keyof typeof EXIT; reason: string; next: string; warnings: string[]; limits: Limits; tasks: Item[]; seconds: number; author: Author;
};
type Flags = { repo?: string; approve?: string; answer?: string; retry?: boolean; date?: string; 'max-calls'?: string; 'max-minutes'?: string };

class Halt extends Error {
  status: Queue['status']; next: string;
  constructor(status: Queue['status'], reason: string, next = '') { super(reason); this.status = status; this.next = next; }
}

const dirOf = (id: string) => join(QUEUES, basename(id));
const clean = (repo: string) => !git(repo, 'status', '--porcelain').trim();
const headOf = (repo: string) => git(repo, 'rev-parse', 'HEAD').trim();

function save(q: Queue) {
  const file = join(dirOf(q.id), 'queue.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(q, null, 2));
  renameSync(`${file}.tmp`, file);
}
function read(id: string): Queue {
  const file = join(dirOf(id), 'queue.json');
  if (!existsSync(file)) throw new Error(`Queue ${id} does not exist in ${QUEUES}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
/** One process per queue. A lock left by a dead process is taken over. */
function lock(id: string): () => void {
  const file = join(dirOf(id), 'lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      if (alive(Number(readFileSync(file, 'utf8')))) break;
      rmSync(file, { force: true });
    }
  }
  throw new Error(`Queue ${id} is still active`);
}

function positive(value: unknown, name: string, integer = false): number {
  const n = Number(value);
  if (!(n > 0) || !Number.isFinite(n) || (integer && !Number.isInteger(n))) throw new Error(`${name} must be a positive ${integer ? 'integer' : 'number'}`);
  return n;
}
const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
/** Unknown keys are refused: a misspelled "requiresApproval" must not silently skip the approval. */
function onlyKeys(value: any, keys: string[], where: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be an object`);
  const unknown = Object.keys(value).filter((k) => !keys.includes(k));
  if (unknown.length) throw new Error(`${where}: unknown keys: ${unknown.join(', ')}`);
}

/** Validates the queue file and returns the tasks in execution order (dependencies first, else file order). */
function parse(file: string): { tasks: Task[]; limits: Limits; copy: string[] } {
  const spec = JSON.parse(readFileSync(file, 'utf8'));
  onlyKeys(spec, ['test', 'copy', 'limits', 'tasks'], 'Queue file');
  if (!Array.isArray(spec.tasks) || !spec.tasks.length) throw new Error('"tasks" must be a non-empty list');
  const tasks: Task[] = spec.tasks.map((t: any, i: number) => {
    onlyKeys(t, ['id', 'objective', 'acceptance', 'dependsOn', 'requiresApproval', 'test', 'commit'], `Task ${i + 1}`);
    const { id, objective, acceptance, dependsOn = [], requiresApproval = false, test = spec.test } = t;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(id)) throw new Error(`Task ${i + 1}: invalid "id" (letters, digits, - and _)`);
    if (!isText(objective)) throw new Error(`${id}: missing "objective"`);
    if (!isTextList(acceptance) || !acceptance.length) throw new Error(`${id}: "acceptance" must be a non-empty list of strings`);
    if (!isTextList(dependsOn)) throw new Error(`${id}: "dependsOn" must be a list of IDs`);
    if (typeof requiresApproval !== 'boolean') throw new Error(`${id}: "requiresApproval" must be true or false`);
    if (!isText(test)) throw new Error(`${id}: missing "test" command`);
    const commit = t.commit ?? `feat: ${objective.split('\n')[0].slice(0, 72).trim()}`;
    if (!isText(commit) || commit.includes('\n') || !isConventional(commit)) throw new Error(`${id}: "commit" must be a Conventional Commits subject, e.g. "fix(parser): reject empty text"`);
    return { id, objective, acceptance, dependsOn, requiresApproval, test, commit };
  });
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length) throw new Error('Task IDs must be unique');
  for (const t of tasks) for (const d of t.dependsOn) if (!ids.has(d)) throw new Error(`${t.id}: unknown dependency: ${d}`);
  const ordered: Task[] = [], placed = new Set<string>();
  while (ordered.length < tasks.length) {
    const next = tasks.find((t) => !placed.has(t.id) && t.dependsOn.every((d) => placed.has(d)));
    if (!next) throw new Error(`Dependency cycle between: ${tasks.filter((t) => !placed.has(t.id)).map((t) => t.id).join(', ')}`);
    ordered.push(next);
    placed.add(next.id);
  }
  onlyKeys(spec.limits ?? {}, ['maxCalls', 'maxMinutes'], '"limits"');
  const limits = {
    maxCalls: positive(spec.limits?.maxCalls ?? tasks.length * 6, 'limits.maxCalls', true),
    maxMinutes: positive(spec.limits?.maxMinutes ?? 120, 'limits.maxMinutes'),
  };
  const copy = spec.copy ?? [];
  if (!isTextList(copy) || copy.some((p) => isAbsolute(p) || normalize(p).startsWith('..') || /^\.(git)?(\/|$)/.test(normalize(p)))) {
    throw new Error('"copy" must contain relative paths inside the repository');
  }
  return { tasks: ordered, limits, copy };
}

/** Builds the private clone all agents work in. The source repository is only read. */
function create(repoArg: string, file: string): Queue {
  const { tasks, limits, copy } = parse(file);
  const source = realpathSync(repoArg);
  if (realpathSync(git(source, 'rev-parse', '--show-toplevel').trim()) !== source) throw new Error('--repo must be the root of the Git repository');
  const base = headOf(source);
  for (const p of copy) {
    try { git(source, 'check-ignore', '-q', p); } catch { throw new Error(`"copy": ${p} is not ignored by Git`); }
    if (!existsSync(join(source, p))) throw new Error(`"copy": ${p} does not exist in the repository`);
  }
  const identity = author(source);
  preflight(source);
  const id = `q${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}-${process.pid}`;
  const repo = join(dirOf(id), 'repo'), branch = `orch/${id}`;
  mkdirSync(dirOf(id), { recursive: true });
  git(source, '-c', 'core.hooksPath=/dev/null', 'clone', '-q', '--no-hardlinks', source, repo);
  git(repo, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '-b', branch, base);
  git(repo, 'remote', 'remove', 'origin');
  for (const p of copy) cpSync(join(source, p), join(repo, p), { recursive: true, verbatimSymlinks: true });
  if (!clean(repo)) throw new Error(`The clone is not clean after copying. Check .gitignore: ${repo}`);
  const warnings = clean(source) ? [] : ['The source repository had uncommitted changes. The queue starts from HEAD and does NOT include them.'];
  const q: Queue = { id, source, repo, branch, base, head: base, pid: process.pid, createdAt: new Date().toISOString(),
    status: 'running', reason: '', next: '', warnings, limits, seconds: 0, author: identity, tasks: tasks.map((t) => ({ ...t, done: false, approved: false, runs: [] })) };
  save(q);
  return q;
}

const stateOf = (runId: string | undefined) => (runId && existsSync(join(RUNS, runId, 'state.json')) ? load(runId) : undefined);
const runsOf = (t: Item) => t.runs.map(stateOf).filter((s): s is State => !!s);
/**
 * Calls come from the run histories, saved before each call. Time is the wall time measured around each run;
 * the step durations cover a run that died before the queue could save it.
 */
function used(q: Queue) {
  const history = q.tasks.flatMap(runsOf).flatMap((s) => s.history);
  return { calls: history.filter((h) => h.model).length, seconds: Math.max(q.seconds, history.reduce((n, h) => n + h.seconds, 0)) };
}
const callsVeto = (q: Queue) => (used(q).calls >= q.limits.maxCalls ? `The budget of ${q.limits.maxCalls} model calls is used up` : undefined);
const timeReason = (q: Queue) => `The total duration of ${q.limits.maxMinutes} minutes is used up`;

/** Commits the reviewed tree. The trailer lets a resume recognise a commit made just before a crash. */
function checkpoint(q: Queue, t: Item, s: State) {
  if (treeHash(s) !== s.reviewedHash) throw new Halt('failed', `${t.id}: the clone changed after review. Not committing: ${q.repo}`);
  git(q.repo, 'add', '-A');
  const unsafe = forbidden(q.repo);
  if (unsafe.length) {
    git(q.repo, 'reset', '-q');
    throw new Halt('blocked', `${t.id}: not committing: ${unsafe.join(', ')}. See ${q.repo}`, '--retry');
  }
  if (clean(q.repo)) return finish(q, t);
  const identity = ['-c', `user.name=${q.author.name}`, '-c', `user.email=${q.author.email}`];
  git(q.repo, ...identity, ...COMMIT, 'commit', '-q', '--no-verify', '-m', `${t.commit}\n\nOrch-Task: ${q.id}/${t.id}`);
  finish(q, t, headOf(q.repo));
}
function finish(q: Queue, t: Item, sha?: string) {
  Object.assign(t, { done: true, sha, doneAt: new Date().toISOString() });
  q.head = sha ?? q.head;
  save(q);
  console.log(`[${q.id}] ${t.id}: ${sha ? `checkpoint ${sha.slice(0, 10)}` : 'nothing to commit'}`);
}

async function runTask(q: Queue, t: Item, flags: Flags) {
  const head = headOf(q.repo);
  if (head !== q.head) {
    const [parent, trailer] = git(q.repo, 'log', '-1', '--format=%P%x00%(trailers:key=Orch-Task,valueonly)').split('\0');
    if (parent !== q.head || trailer.trim() !== `${q.id}/${t.id}`) throw new Halt('failed', `The clone HEAD is not the last checkpoint (${q.head.slice(0, 10)}): ${q.repo}`);
    return finish(q, t, head);
  }
  if (t.requiresApproval && !t.approved) throw new Halt('paused', `Task ${t.id} needs explicit approval: ${t.objective}`, `--approve ${t.id}`);

  let s = stateOf(t.runs.at(-1));
  if (s?.status === 'ready_for_human' && !flags.retry) return checkpoint(q, t, s);
  if (s?.status === 'blocked' && !flags.retry) throw new Halt('blocked', `${t.id}: ${s.reason}`, '--retry');
  if (s && flags.retry) {
    git(q.repo, '-c', `user.name=${q.author.name}`, '-c', `user.email=${q.author.email}`, ...COMMIT, 'stash', 'push', '-q', '-u', '-m', `blocked attempt ${s.id}`);
    flags.retry = false;
    s = undefined;
  }
  if (used(q).seconds >= q.limits.maxMinutes * 60) throw new Halt('paused', timeReason(q), '--max-minutes <M>');
  if (!s) {
    if (!clean(q.repo)) throw new Halt('failed', `The clone has uncommitted changes before ${t.id}: ${q.repo}`);
    const last = t.runs.at(-1);
    const runId = last && !stateOf(last) ? last : `${q.id}-${t.id}${t.runs.length ? `-${t.runs.length + 1}` : ''}`;
    if (runId !== last) t.runs.push(runId);
    save(q);
    const task = `${t.objective}\n\nAcceptance criteria:\n${t.acceptance.map((a) => `- ${a}`).join('\n')}`;
    s = newRun({ id: runId, queue: q.id, repo: q.repo, base: q.head, task, test: t.test });
  } else {
    if (s.question && !s.answer) {
      if (!flags.answer) throw new Halt('paused', `${t.id} asks: ${s.question}`, '--answer "..."');
      s.answer = flags.answer;
      flags.answer = undefined;
    }
    s.interventions++;
  }
  preflight(q.repo);
  let expired = false;
  const before = used(q).seconds, started = Date.now();
  const deadline = setTimeout(() => { expired = true; interrupt(); }, Math.min((q.limits.maxMinutes * 60 - before) * 1000, 2 ** 31 - 1));
  try {
    await drive(s, () => callsVeto(q));
  } finally {
    clearTimeout(deadline);
    // A timer may fire a few ms early; an expired budget must read as fully used.
    q.seconds = expired ? Math.max(q.limits.maxMinutes * 60, before) : before + (Date.now() - started) / 1000;
    save(q);
  }
  if (s.status === 'ready_for_human') return checkpoint(q, t, s);
  if (expired && s.status === 'interrupted') throw new Halt('paused', timeReason(q), '--max-minutes <M>');
  if (s.question) throw new Halt('paused', `${t.id} asks: ${s.question}`, '--answer "..."');
  const next = s.status === 'blocked' ? '--retry' : callsVeto(q) === s.reason ? '--max-calls <N>' : '';
  throw new Halt(s.status, `${t.id}: ${s.reason}`, next);
}

function report(q: Queue) {
  const u = used(q);
  const tokens = (runs: State[]) => (['input', 'cached', 'output'] as const)
    .map((k) => runs.flatMap((s) => s.history).reduce((n, h) => n + (h.usage?.[k] ?? 0), 0)).join(' / ');
  const rows = q.tasks.map((t) => {
    const runs = runsOf(t), last = runs.at(-1), history = runs.flatMap((s) => s.history);
    const status = t.done ? 'done' : last ? last.status : 'not started';
    return `| ${t.id} | ${t.dependsOn.join(', ') || '-'} | ${status} | ${t.sha?.slice(0, 10) ?? '-'} | ${last?.round ?? 0} | ${history.filter((h) => h.model).length} | ${history.reduce((n, h) => n + h.seconds, 0).toFixed(1)}s | ${tokens(runs)} | ${last ? `../../${last.id}/report.md` : '-'} |`;
  });
  const notes = q.tasks.flatMap((t) => {
    const s = runsOf(t).at(-1);
    if (!s) return [];
    const findings = s.findings.map((f) => `\n  - ${f.severity}${isActionable(s)(f) ? '' : ' (informational)'} ${f.file}:${f.line} ${f.problem}`).join('');
    return [`- **${t.id}**: ${s.summary || '-'}${findings}`];
  });
  const done = q.tasks.filter((t) => t.done).length;
  writeFileSync(join(dirOf(q.id), 'report.md'), `# Queue report ${q.id}: ${q.status}
${q.reason ? `\n**Reason:** ${q.reason}\n` : ''}${q.status === 'done' ? '' : `\nContinue with: \`queue resume ${q.id}${q.next ? ` ${q.next}` : ''}\`\n`}${q.warnings.map((w) => `\n**Warning:** ${w}\n`).join('')}
- Tasks done: ${done}/${q.tasks.length}
- Model calls: ${u.calls}/${q.limits.maxCalls}
- Active time: ${u.seconds.toFixed(1)}s of ${q.limits.maxMinutes * 60}s
- Tokens (in / cache / out): ${tokens(q.tasks.flatMap(runsOf))}
- Source repository: ${q.source} (base ${q.base.slice(0, 10)}, not modified by the orchestrator)
- Working clone: ${q.repo} (branch ${q.branch})
- Commit author: ${q.author.name} <${q.author.email}>

| Task | Depends on | Status | Commit | Rounds | Calls | Time | Tokens | Report |
|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}

## Summaries and findings
${notes.join('\n') || '-'}

## Taking the result
${done ? `Check it, then run these yourself (nothing happens automatically):
\`\`\`bash
git -C ${q.source} fetch ${q.repo} ${q.branch}:${q.branch}
git -C ${q.source} log -p ${q.base.slice(0, 10)}..${q.branch}
git -C ${q.source} merge ${q.branch}
\`\`\`
${q.status === 'done' ? '' : 'The queue is not complete: the branch holds only the finished tasks.'}` : 'No task finished.'}
`);
}

/** Tasks finished on one local day, with their commits. Built from the queue files and the clones. */
function daily(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be YYYY-MM-DD');
  const queues = existsSync(QUEUES) ? readdirSync(QUEUES).filter((d) => existsSync(join(QUEUES, d, 'queue.json'))).sort().map(read) : [];
  const rows = queues.flatMap((q) => q.tasks.filter((t) => t.doneAt && new Date(t.doneAt).toLocaleDateString('sv') === date).map((t) => {
    let integrated = '-';
    if (t.sha) try { git(q.source, 'merge-base', '--is-ancestor', t.sha, 'HEAD'); integrated = 'yes'; } catch { integrated = 'no'; }
    return `| ${basename(q.source)} | ${q.id} | ${t.id} | ${t.sha?.slice(0, 10) ?? 'no commit'} | ${t.commit.replaceAll('|', '\\|')} | ${integrated} |`;
  }));
  return `# Daily report ${date}

Tasks done: ${rows.length}
${rows.length ? `
| Repo | Queue | Task | Commit | Subject | In source HEAD |
|---|---|---|---|---|---|
${rows.join('\n')}
` : ''}`;
}

async function execute(q: Queue, flags: Flags) {
  Object.assign(q, { status: 'running', pid: process.pid, reason: '', next: '' });
  save(q);
  let stopped = false;
  const stop = () => { stopped = true; interrupt(); };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, stop);
  try {
    for (const t of q.tasks) {
      if (t.done) continue;
      if (stopped) throw new Halt('interrupted', 'Interrupted by the user');
      console.log(`\n[${q.id}] task ${t.id}`);
      await runTask(q, t, flags);
    }
    q.status = 'done';
  } catch (e: any) {
    Object.assign(q, { status: e instanceof Halt ? e.status : 'failed', reason: e.message, next: e instanceof Halt ? e.next : '' });
  }
  save(q);
  report(q);
  console.log(`\nQueue ${q.id}: ${q.status}${q.reason ? `: ${q.reason}` : ''}\nReport: ${join(dirOf(q.id), 'report.md')}`);
  if (q.status !== 'done') console.log(`Continue with: queue resume ${q.id}${q.next ? ` ${q.next}` : ''}`);
  process.exitCode = EXIT[q.status];
}

export async function queueMain(sub: string | undefined, target: string | undefined, flags: Flags, usage: string) {
  if (sub === 'report') return console.log(daily(flags.date ?? new Date().toLocaleDateString('sv')));
  if (sub === 'identity' && flags.repo) {
    const { name, email } = author(flags.repo);
    return console.log(`Configured author: ${name} <${email}>\nGitHub: ${githubAssociation(email)}`);
  }
  if (sub === 'status') {
    const ids = target ? [target] : existsSync(QUEUES) ? readdirSync(QUEUES).filter((d) => existsSync(join(QUEUES, d, 'queue.json'))).sort() : [];
    for (const q of ids.map(read)) {
      const status = q.status === 'running' && !alive(q.pid) ? 'killed' : q.status;
      console.log(`${q.id}  ${status}  ${q.tasks.filter((t) => t.done).length}/${q.tasks.length}  ${q.source}`);
      if (target) for (const t of q.tasks) console.log(`  ${t.id}: ${t.done ? 'done' : stateOf(t.runs.at(-1))?.status ?? 'not started'}`);
    }
    return;
  }
  if (sub === 'run' && flags.repo && target) {
    if (flags.approve || flags.answer || flags.retry || flags['max-calls'] || flags['max-minutes']) throw new Error(usage);
    const q = create(flags.repo, target);
    console.log(`Queue ${q.id}: ${q.tasks.map((t) => t.id).join(' -> ')}${q.warnings.map((w) => `\nWarning: ${w}`).join('')}`);
    const release = lock(q.id);
    try { await execute(q, {}); } finally { release(); }
    return;
  }
  if (sub !== 'resume' || !target) throw new Error(usage);
  read(target);
  const release = lock(target);
  try {
    const q = read(target);
    if (q.status === 'done') throw new Error('The queue is already done');
    const current = q.tasks.find((t) => !t.done), s = stateOf(current?.runs.at(-1));
    if (flags.approve) {
      const t = q.tasks.find((x) => x.id === flags.approve);
      if (!t?.requiresApproval || t.done) throw new Error(`Task ${flags.approve} is not waiting for approval`);
      t.approved = true;
    }
    if (flags.answer && !s?.question) throw new Error('The queue is not waiting for an answer');
    if (flags.retry && q.status !== 'blocked' && s?.status !== 'blocked') throw new Error('--retry is only for a blocked task');
    if (flags['max-calls']) q.limits.maxCalls = positive(flags['max-calls'], '--max-calls', true);
    if (flags['max-minutes']) q.limits.maxMinutes = positive(flags['max-minutes'], '--max-minutes');
    await execute(q, flags);
  } finally {
    release();
  }
}
