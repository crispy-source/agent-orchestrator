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
  if (!existsSync(file)) throw new Error(`Coada ${id} nu există în ${QUEUES}`);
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
  throw new Error(`Coada ${id} este încă activă`);
}

function positive(value: unknown, name: string, integer = false): number {
  const n = Number(value);
  if (!(n > 0) || !Number.isFinite(n) || (integer && !Number.isInteger(n))) throw new Error(`${name} trebuie să fie un număr ${integer ? 'întreg ' : ''}pozitiv`);
  return n;
}
const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
/** Unknown keys are refused: a misspelled "requiresApproval" must not silently skip the approval. */
function onlyKeys(value: any, keys: string[], where: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} trebuie să fie un obiect`);
  const unknown = Object.keys(value).filter((k) => !keys.includes(k));
  if (unknown.length) throw new Error(`${where}: chei necunoscute: ${unknown.join(', ')}`);
}

/** Validates the queue file and returns the tasks in execution order (dependencies first, else file order). */
function parse(file: string): { tasks: Task[]; limits: Limits; copy: string[] } {
  const spec = JSON.parse(readFileSync(file, 'utf8'));
  onlyKeys(spec, ['test', 'copy', 'limits', 'tasks'], 'Fișierul cozii');
  if (!Array.isArray(spec.tasks) || !spec.tasks.length) throw new Error('"tasks" trebuie să fie o listă nevidă');
  const tasks: Task[] = spec.tasks.map((t: any, i: number) => {
    onlyKeys(t, ['id', 'objective', 'acceptance', 'dependsOn', 'requiresApproval', 'test', 'commit'], `Sarcina ${i + 1}`);
    const { id, objective, acceptance, dependsOn = [], requiresApproval = false, test = spec.test } = t;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(id)) throw new Error(`Sarcina ${i + 1}: "id" invalid (litere, cifre, - și _)`);
    if (!isText(objective)) throw new Error(`${id}: lipsește "objective"`);
    if (!isTextList(acceptance) || !acceptance.length) throw new Error(`${id}: "acceptance" trebuie să fie o listă nevidă de texte`);
    if (!isTextList(dependsOn)) throw new Error(`${id}: "dependsOn" trebuie să fie o listă de ID-uri`);
    if (typeof requiresApproval !== 'boolean') throw new Error(`${id}: "requiresApproval" trebuie să fie true sau false`);
    if (!isText(test)) throw new Error(`${id}: lipsește comanda "test"`);
    const commit = t.commit ?? `feat: ${objective.split('\n')[0].slice(0, 72).trim()}`;
    if (!isText(commit) || commit.includes('\n') || !isConventional(commit)) throw new Error(`${id}: "commit" trebuie să fie un subiect Conventional Commits, de ex. "fix(parser): respinge textul gol"`);
    return { id, objective, acceptance, dependsOn, requiresApproval, test, commit };
  });
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length) throw new Error('ID-urile sarcinilor trebuie să fie unice');
  for (const t of tasks) for (const d of t.dependsOn) if (!ids.has(d)) throw new Error(`${t.id}: dependență inexistentă: ${d}`);
  const ordered: Task[] = [], placed = new Set<string>();
  while (ordered.length < tasks.length) {
    const next = tasks.find((t) => !placed.has(t.id) && t.dependsOn.every((d) => placed.has(d)));
    if (!next) throw new Error(`Ciclu de dependențe între: ${tasks.filter((t) => !placed.has(t.id)).map((t) => t.id).join(', ')}`);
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
    throw new Error('"copy" trebuie să conțină căi relative din interiorul repo-ului');
  }
  return { tasks: ordered, limits, copy };
}

/** Builds the private clone all agents work in. The source repository is only read. */
function create(repoArg: string, file: string): Queue {
  const { tasks, limits, copy } = parse(file);
  const source = realpathSync(repoArg);
  if (realpathSync(git(source, 'rev-parse', '--show-toplevel').trim()) !== source) throw new Error('--repo trebuie să fie rădăcina repo-ului Git');
  const base = headOf(source);
  for (const p of copy) {
    try { git(source, 'check-ignore', '-q', p); } catch { throw new Error(`"copy": ${p} nu este ignorat de Git`); }
    if (!existsSync(join(source, p))) throw new Error(`"copy": ${p} nu există în repo`);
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
  if (!clean(repo)) throw new Error(`Clona nu este curată după copiere. Verifică .gitignore: ${repo}`);
  const warnings = clean(source) ? [] : ['Repo-ul sursă avea modificări necomise. Coada pornește din HEAD și NU le include.'];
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
const callsVeto = (q: Queue) => (used(q).calls >= q.limits.maxCalls ? `Bugetul de ${q.limits.maxCalls} apeluri la modele este epuizat` : undefined);
const timeReason = (q: Queue) => `Durata totală de ${q.limits.maxMinutes} minute este epuizată`;

/** Commits the reviewed tree. The trailer lets a resume recognise a commit made just before a crash. */
function checkpoint(q: Queue, t: Item, s: State) {
  if (treeHash(s) !== s.reviewedHash) throw new Halt('failed', `${t.id}: clona s-a schimbat după review. Nu fac commit: ${q.repo}`);
  git(q.repo, 'add', '-A');
  const unsafe = forbidden(q.repo);
  if (unsafe.length) {
    git(q.repo, 'reset', '-q');
    throw new Halt('blocked', `${t.id}: nu fac commit: ${unsafe.join(', ')}. Vezi ${q.repo}`, '--retry');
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
  console.log(`[${q.id}] ${t.id}: ${sha ? `checkpoint ${sha.slice(0, 10)}` : 'fără modificări de comis'}`);
}

async function runTask(q: Queue, t: Item, flags: Flags) {
  const head = headOf(q.repo);
  if (head !== q.head) {
    const [parent, trailer] = git(q.repo, 'log', '-1', '--format=%P%x00%(trailers:key=Orch-Task,valueonly)').split('\0');
    if (parent !== q.head || trailer.trim() !== `${q.id}/${t.id}`) throw new Halt('failed', `HEAD din clonă nu este ultimul checkpoint (${q.head.slice(0, 10)}): ${q.repo}`);
    return finish(q, t, head);
  }
  if (t.requiresApproval && !t.approved) throw new Halt('paused', `Sarcina ${t.id} necesită aprobare explicită: ${t.objective}`, `--approve ${t.id}`);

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
    if (!clean(q.repo)) throw new Halt('failed', `Clona are modificări necomise înainte de ${t.id}: ${q.repo}`);
    const last = t.runs.at(-1);
    const runId = last && !stateOf(last) ? last : `${q.id}-${t.id}${t.runs.length ? `-${t.runs.length + 1}` : ''}`;
    if (runId !== last) t.runs.push(runId);
    save(q);
    const task = `${t.objective}\n\nAcceptance criteria:\n${t.acceptance.map((a) => `- ${a}`).join('\n')}`;
    s = newRun({ id: runId, queue: q.id, repo: q.repo, base: q.head, task, test: t.test });
  } else {
    if (s.question && !s.answer) {
      if (!flags.answer) throw new Halt('paused', `${t.id} întreabă: ${s.question}`, '--answer "..."');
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
  if (s.question) throw new Halt('paused', `${t.id} întreabă: ${s.question}`, '--answer "..."');
  const next = s.status === 'blocked' ? '--retry' : callsVeto(q) === s.reason ? '--max-calls <N>' : '';
  throw new Halt(s.status, `${t.id}: ${s.reason}`, next);
}

function report(q: Queue) {
  const u = used(q);
  const tokens = (runs: State[]) => (['input', 'cached', 'output'] as const)
    .map((k) => runs.flatMap((s) => s.history).reduce((n, h) => n + (h.usage?.[k] ?? 0), 0)).join(' / ');
  const rows = q.tasks.map((t) => {
    const runs = runsOf(t), last = runs.at(-1), history = runs.flatMap((s) => s.history);
    const status = t.done ? 'finalizată' : last ? last.status : 'neîncepută';
    return `| ${t.id} | ${t.dependsOn.join(', ') || '-'} | ${status} | ${t.sha?.slice(0, 10) ?? '-'} | ${last?.round ?? 0} | ${history.filter((h) => h.model).length} | ${history.reduce((n, h) => n + h.seconds, 0).toFixed(1)}s | ${tokens(runs)} | ${last ? `../../${last.id}/report.md` : '-'} |`;
  });
  const notes = q.tasks.flatMap((t) => {
    const s = runsOf(t).at(-1);
    if (!s) return [];
    const findings = s.findings.map((f) => `\n  - ${f.severity}${isActionable(s)(f) ? '' : ' (informativ)'} ${f.file}:${f.line} ${f.problem}`).join('');
    return [`- **${t.id}**: ${s.summary || '-'}${findings}`];
  });
  const done = q.tasks.filter((t) => t.done).length;
  writeFileSync(join(dirOf(q.id), 'report.md'), `# Raport coadă ${q.id}: ${q.status}
${q.reason ? `\n**Motiv:** ${q.reason}\n` : ''}${q.status === 'done' ? '' : `\nContinuă cu: \`queue resume ${q.id}${q.next ? ` ${q.next}` : ''}\`\n`}${q.warnings.map((w) => `\n**Atenție:** ${w}\n`).join('')}
- Sarcini finalizate: ${done}/${q.tasks.length}
- Apeluri la modele: ${u.calls}/${q.limits.maxCalls}
- Timp activ: ${u.seconds.toFixed(1)}s din ${q.limits.maxMinutes * 60}s
- Tokeni (in / cache / out): ${tokens(q.tasks.flatMap(runsOf))}
- Repo sursă: ${q.source} (bază ${q.base.slice(0, 10)}, nemodificat de orchestrator)
- Clonă de lucru: ${q.repo} (branch ${q.branch})
- Autor commit-uri: ${q.author.name} <${q.author.email}>

| Sarcină | Depinde de | Stare | Commit | Runde | Apeluri | Timp | Tokeni | Raport |
|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}

## Rezumate și observații
${notes.join('\n') || '-'}

## Preluarea rezultatului
${done ? `Verifică, apoi rulează tu (nimic nu se face automat):
\`\`\`bash
git -C ${q.source} fetch ${q.repo} ${q.branch}:${q.branch}
git -C ${q.source} log -p ${q.base.slice(0, 10)}..${q.branch}
git -C ${q.source} merge ${q.branch}
\`\`\`
${q.status === 'done' ? '' : 'Coada nu este completă: branch-ul conține doar sarcinile finalizate.'}` : 'Nicio sarcină finalizată.'}
`);
}

/** Tasks finished on one local day, with their commits. Built from the queue files and the clones. */
function daily(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date trebuie să fie AAAA-LL-ZZ');
  const queues = existsSync(QUEUES) ? readdirSync(QUEUES).filter((d) => existsSync(join(QUEUES, d, 'queue.json'))).sort().map(read) : [];
  const rows = queues.flatMap((q) => q.tasks.filter((t) => t.doneAt && new Date(t.doneAt).toLocaleDateString('sv') === date).map((t) => {
    let integrated = '-';
    if (t.sha) try { git(q.source, 'merge-base', '--is-ancestor', t.sha, 'HEAD'); integrated = 'da'; } catch { integrated = 'nu'; }
    return `| ${basename(q.source)} | ${q.id} | ${t.id} | ${t.sha?.slice(0, 10) ?? 'fără commit'} | ${t.commit.replaceAll('|', '\\|')} | ${integrated} |`;
  }));
  return `# Raport zilnic ${date}

Sarcini finalizate: ${rows.length}
${rows.length ? `
| Repo | Coadă | Sarcină | Commit | Subiect | În HEAD-ul sursei |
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
      if (stopped) throw new Halt('interrupted', 'Întrerupt de utilizator');
      console.log(`\n[${q.id}] sarcina ${t.id}`);
      await runTask(q, t, flags);
    }
    q.status = 'done';
  } catch (e: any) {
    Object.assign(q, { status: e instanceof Halt ? e.status : 'failed', reason: e.message, next: e instanceof Halt ? e.next : '' });
  }
  save(q);
  report(q);
  console.log(`\nCoada ${q.id}: ${q.status}${q.reason ? `: ${q.reason}` : ''}\nRaport: ${join(dirOf(q.id), 'report.md')}`);
  if (q.status !== 'done') console.log(`Continuă cu: queue resume ${q.id}${q.next ? ` ${q.next}` : ''}`);
  process.exitCode = EXIT[q.status];
}

export async function queueMain(sub: string | undefined, target: string | undefined, flags: Flags, usage: string) {
  if (sub === 'report') return console.log(daily(flags.date ?? new Date().toLocaleDateString('sv')));
  if (sub === 'identity' && flags.repo) {
    const { name, email } = author(flags.repo);
    return console.log(`Autor configurat: ${name} <${email}>\nGitHub: ${githubAssociation(email)}`);
  }
  if (sub === 'status') {
    const ids = target ? [target] : existsSync(QUEUES) ? readdirSync(QUEUES).filter((d) => existsSync(join(QUEUES, d, 'queue.json'))).sort() : [];
    for (const q of ids.map(read)) {
      const status = q.status === 'running' && !alive(q.pid) ? 'întrerupt brusc' : q.status;
      console.log(`${q.id}  ${status}  ${q.tasks.filter((t) => t.done).length}/${q.tasks.length}  ${q.source}`);
      if (target) for (const t of q.tasks) console.log(`  ${t.id}: ${t.done ? 'finalizată' : stateOf(t.runs.at(-1))?.status ?? 'neîncepută'}`);
    }
    return;
  }
  if (sub === 'run' && flags.repo && target) {
    if (flags.approve || flags.answer || flags.retry || flags['max-calls'] || flags['max-minutes']) throw new Error(usage);
    const q = create(flags.repo, target);
    console.log(`Coada ${q.id}: ${q.tasks.map((t) => t.id).join(' -> ')}${q.warnings.map((w) => `\nAtenție: ${w}`).join('')}`);
    const release = lock(q.id);
    try { await execute(q, {}); } finally { release(); }
    return;
  }
  if (sub !== 'resume' || !target) throw new Error(usage);
  read(target);
  const release = lock(target);
  try {
    const q = read(target);
    if (q.status === 'done') throw new Error('Coada este deja finalizată');
    const current = q.tasks.find((t) => !t.done), s = stateOf(current?.runs.at(-1));
    if (flags.approve) {
      const t = q.tasks.find((x) => x.id === flags.approve);
      if (!t?.requiresApproval || t.done) throw new Error(`Sarcina ${flags.approve} nu așteaptă aprobare`);
      t.approved = true;
    }
    if (flags.answer && !s?.question) throw new Error('Coada nu așteaptă un răspuns');
    if (flags.retry && q.status !== 'blocked' && s?.status !== 'blocked') throw new Error('--retry este doar pentru o sarcină blocată');
    if (flags['max-calls']) q.limits.maxCalls = positive(flags['max-calls'], '--max-calls', true);
    if (flags['max-minutes']) q.limits.maxMinutes = positive(flags['max-minutes'], '--max-minutes');
    await execute(q, flags);
  } finally {
    release();
  }
}
