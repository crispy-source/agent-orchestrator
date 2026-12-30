/** Commit rules for queue checkpoints. Reads the Git and GitHub configuration, never writes it. */
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

export type Author = { name: string; email: string };
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });

/** The identity the user configured for this repository. Checkpoints are never attributed to a made-up one. */
export function author(repo: string): Author {
  const get = (key: string) => { try { return run('git', ['-C', repo, 'config', '--get', key]).trim(); } catch { return ''; } };
  const name = get('user.name'), email = get('user.email');
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new Error('Git has no user.name and valid user.email for this repository. Set them yourself; the orchestrator does not change the configuration.');
  }
  return { name, email };
}

/** Is the email linked to the account `gh` is logged in as? Other addresses of the account are never printed. */
export function githubAssociation(email: string): string {
  const gh = (path: string) => JSON.parse(run('gh', ['api', path]));
  let login: string, id: number;
  try { ({ login, id } = gh('user')); } catch { return 'UNVERIFIED: gh is missing or not logged in'; }
  const mail = email.toLowerCase();
  if ([`${id}+${login}`, login].some((u) => `${u}@users.noreply.github.com`.toLowerCase() === mail)) return `CONFIRMED: noreply address of account ${login}`;
  try {
    const found = gh('user/emails').find((e: any) => e.email.toLowerCase() === mail);
    if (found?.verified) return `CONFIRMED: verified address of account ${login}`;
    return `NOT LINKED: the address ${found ? 'is not verified' : 'is not listed'} in account ${login}`;
  } catch {
    return `UNVERIFIED: the gh token cannot read the addresses of account ${login}. Check https://github.com/settings/emails or run: gh auth refresh -h github.com -s user:email`;
  }
}

const TYPES = 'feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert';
export const isConventional = (subject: string) => new RegExp(`^(${TYPES})(\\([\\w./-]+\\))?!?: \\S.*$`).test(subject) && subject.length <= 100;

const FORBIDDEN_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|credentials\.json|settings\.local\.json|id_(rsa|ed25519|ecdsa)|\.DS_Store)$|\.(pem|key|p12|pfx|log|tmp|swp)$/;
const FORBIDDEN_DIR = /(^|\/)(node_modules|__pycache__|coverage|\.cache)\//;
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_\w{40}|\bsk-(ant-|proj-)?[A-Za-z0-9_-]{32}|\bxox[abprs]-[A-Za-z0-9-]{20}/;

/** Staged files that must not be committed. Returns names and reasons, never the matched text. */
export function forbidden(repo: string): string[] {
  const staged = (...args: string[]) => run('git', ['-C', repo, 'diff', '--cached', '--no-renames', '--diff-filter=AM', ...args]);
  return staged('--name-only', '-z').split('\0').filter(Boolean).flatMap((file) => {
    const name = basename(file);
    if ((FORBIDDEN_FILE.test(name) && !/^\.env\.(example|sample|template)$/.test(name)) || FORBIDDEN_DIR.test(file)) return [`${file} (private or temporary file)`];
    const added = staged('-U0', '--no-ext-diff', '--no-textconv', '--text', '--', `:(literal)${file}`).split('\n').filter((l) => l.startsWith('+'));
    return added.some((l) => SECRET.test(l)) ? [`${file} (seems to contain a secret)`] : [];
  });
}
