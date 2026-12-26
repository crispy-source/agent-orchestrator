import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
export const config = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));

export type Usage = { input: number; cached: number; output: number };
export type AgentResult = { output: any; usage: Usage; sessionId?: string; denials?: number };
type ExecOptions = { cwd: string; env: NodeJS.ProcessEnv; log: string; input?: string; timeoutMs: number };

export class AgentError extends Error {
  limit: boolean;
  constructor(message: string) {
    super(message);
    this.limit = /(session|weekly|usage|rate|spend\w*) limit|hit your .*limit|too many requests|\b429\b|out of credits/i.test(message);
  }
}
export class Interrupted extends Error {}

let current: ChildProcess | undefined;
let stopping = false;
const killGroup = (child: ChildProcess | undefined, signal: NodeJS.Signals) => {
  try { if (child?.pid) process.kill(-child.pid, signal); } catch { /* already gone */ }
};
export function interrupt() {
  stopping = true;
  const child = current;
  killGroup(child, 'SIGTERM');
  setTimeout(() => killGroup(child, 'SIGKILL'), 5000).unref();
}

/** Runs one process in its own group; stdout goes to `log`, stderr to `log`.err (or both to `log` if merge). */
async function exec(cmd: string, args: string[], o: ExecOptions, merge = false) {
  if (stopping) throw new Interrupted();
  const out = openSync(o.log, 'w');
  const err = merge ? out : openSync(`${o.log}.err`, 'w');
  const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: true, stdio: ['pipe', out, err] });
  current = child;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killGroup(child, 'SIGKILL'); }, o.timeoutMs);
  try {
    child.stdin!.on('error', () => {});
    child.stdin!.end(o.input ?? '');
    const code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c) => resolve(c ?? 1));
    });
    if (stopping) throw new Interrupted();
    return { code, timedOut };
  } finally {
    clearTimeout(timer);
    current = undefined;
    closeSync(out);
    if (!merge) closeSync(err);
  }
}

/** Drops API keys and the parent Claude session, so agents can only use the saved subscription logins. */
export function agentEnv(): NodeJS.ProcessEnv {
  const drop = /^(ANTHROPIC_|OPENAI_|CODEX_API|CODEX_ACCESS|CLAUDE(?!_CONFIG_DIR$))/;
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.test(k)));
}

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const agentTimeout = () => config.agentTimeoutMinutes * 60_000;

export async function runClaude(o: { cwd: string; prompt: string; log: string; resume?: string; inputs?: string }): Promise<AgentResult> {
  const args = ['-p', '--model', config.claudeModel, '--output-format', 'json',
    '--json-schema', read(join(ROOT, 'schemas/implement.json')),
    '--restricted', '--strict-mcp-config', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    '--tools', 'Read,Edit,Write,Glob,Grep'];
  if (o.inputs) args.push('--add-dir', o.inputs);
  if (o.resume) args.push('--resume', o.resume);
  const { code, timedOut } = await exec('claude', args, { cwd: o.cwd, env: agentEnv(), log: o.log, input: o.prompt, timeoutMs: agentTimeout() });
  if (timedOut) throw new AgentError(`Claude a depășit ${config.agentTimeoutMinutes} minute`);
  const raw = read(o.log);
  let r: any;
  try { r = JSON.parse(raw); } catch { throw new AgentError(`Claude (exit ${code}): ${(raw + read(`${o.log}.err`)).trim().slice(-800)}`); }
  if (code !== 0 || r.is_error || !r.structured_output) throw new AgentError(`Claude (exit ${code}): ${r.result ?? r.subtype ?? 'fără output structurat'}`);
  const u = r.usage ?? {};
  return {
    output: r.structured_output, sessionId: r.session_id, denials: r.permission_denials?.length ?? 0,
    usage: { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), cached: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 },
  };
}

export async function runCodex(o: { cwd: string; prompt: string; log: string; images: string[] }): Promise<AgentResult> {
  const last = o.log.replace(/\.jsonl$/, '.json');
  const args = ['exec', '-m', config.codexModel, '--effort', config.codexEffort, '--sandbox', 'read-only', '--ephemeral',
    '--ignore-user-config', '--ignore-rules', '--no-subagents', '--web-search', 'disabled', '--json',
    '--output-schema', join(ROOT, 'schemas/review.json'), '-o', last, ...o.images.map((i) => `--image=${i}`)];
  const { code, timedOut } = await exec('codex', args, { cwd: o.cwd, env: agentEnv(), log: o.log, input: o.prompt, timeoutMs: agentTimeout() });
  if (timedOut) throw new AgentError(`Codex a depășit ${config.agentTimeoutMinutes} minute`);
  const events = read(o.log).split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const failure = events.filter((e) => e.type === 'turn.failed' || e.type === 'error');
  const done = events.findLast((e) => e.type === 'turn.completed');
  let output: any;
  try { output = JSON.parse(read(last)); } catch { /* handled below */ }
  if (code !== 0 || !done || !output) {
    throw new AgentError(`Codex (exit ${code}): ${failure.length ? JSON.stringify(failure) : read(`${o.log}.err`).trim().slice(-800)}`);
  }
  const u = done.usage ?? {}, cached = u.cached_input_tokens ?? 0;
  return { output, usage: { input: (u.input_tokens ?? 0) - cached, cached, output: u.output_tokens ?? 0 } };
}

/** User-supplied command, model-written code: no network, no home directory, read-only system and .git. */
export async function runTests(o: { repo: string; command: string; log: string }) {
  const home = homedir();
  const visible = [join(home, '.nvm'), join(home, '.cache/ms-playwright')].filter(existsSync);
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: process.env.LANG ?? 'C.UTF-8', CI: '1' };
  const git = join(o.repo, '.git');
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', home,
    ...visible.flatMap((p) => ['--ro-bind', p, p]), '--bind', o.repo, o.repo, '--ro-bind', git, git,
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    ...Object.entries(env).flatMap(([k, v]) => ['--setenv', k, v]), '--chdir', o.repo, '/bin/bash', '-c', o.command];
  return exec('bwrap', args, { cwd: o.repo, env: process.env, log: o.log, timeoutMs: config.testTimeoutMinutes * 60_000 }, true);
}
