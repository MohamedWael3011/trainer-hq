import { execFile, execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';

const LOCAL_TIMEOUT_MS = 1_500;
const REMOTE_TIMEOUT_MS = 8_000;
const REFRESH_MS = 30 * 60_000;
const REMOTE_HEAD = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m;
const COMMON_DEFAULTS = ['main', 'master', 'trunk', 'develop'];

type EntryType = { branch?: string; checkedAt: number; fromRemote: boolean };

const cache = new Map<string, EntryType>();

const git = (cwd: string, args: string[]): string | undefined => {
  try {
    return execFileSync('git', args, { cwd, timeout: LOCAL_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).toString().trim();
  } catch {
    return undefined;
  }
};

// What this checkout believes origin's default is. origin/HEAD is only set at clone time, so a repo
// that later switched master -> main still says master here; the remote check below corrects it.
const localDefault = (cwd: string): string | undefined => {
  const head = git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (head?.startsWith('origin/')) return head.slice('origin/'.length);
  return COMMON_DEFAULTS.find((name) => git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]) !== undefined);
};

// Ask the remote itself, in the background, so a run never waits on the network.
const refreshFromRemote = (cwd: string): void => {
  execFile('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd, timeout: REMOTE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } }, (error, stdout) => {
    const branch = error ? undefined : REMOTE_HEAD.exec(stdout)?.[1];
    if (branch) cache.set(cwd, { branch, checkedAt: Date.now(), fromRemote: true });
  });
};

const isRepo = (cwd: string): boolean => existsSync(join(cwd, '.git'));

export const defaultBranch = (cwd: string): string | undefined => {
  if (!isRepo(cwd)) return undefined;
  const entry = cache.get(cwd);
  if (!entry || Date.now() - entry.checkedAt > REFRESH_MS) {
    if (!entry?.fromRemote) cache.set(cwd, { branch: localDefault(cwd), checkedAt: Date.now(), fromRemote: false });
    else entry.checkedAt = Date.now();
    refreshFromRemote(cwd);
  }
  return cache.get(cwd)?.branch;
};

// How to do git and GitHub work from a headless run: no prompts, no editors, the right base branch,
// and say what failed instead of quietly giving up.
export const gitGuidance = (cwd: string, fullAccess = false): string => {
  if (!isRepo(cwd)) return '';
  const base = defaultBranch(cwd);
  return [
    'Git and GitHub: commands run with no terminal, so anything that waits for input hangs. Always pass -m to git commit and --title/--body to gh, and never run commands that open an editor, pager or login prompt.',
    base
      ? `This repo's default branch is \`${base}\`. For new work, \`git fetch origin\` then branch from \`origin/${base}\`, and open pull requests with \`gh pr create --base ${base} --head <branch> --title ... --body ...\`. Don't base work on another branch (such as master) unless the user asks.`
      : 'Before branching or opening a pull request, find the default branch with `gh repo view --json defaultBranchRef -q .defaultBranchRef.name` and branch from `origin/<that branch>`; pass it to `gh pr create --base`.',
    fullAccess
      ? 'You have full git and GitHub access: commit, push and open or update pull requests yourself without asking first. Force pushes, hard resets and git clean are still blocked.'
      : 'Pushing asks the user for approval in Trainer HQ, so go ahead and run it when the task needs it.',
    'If a git or gh command is refused or fails (auth, permissions, conflicts), stop and tell the user exactly what failed and the command they can run, instead of giving up silently.',
  ].join(' ');
};
