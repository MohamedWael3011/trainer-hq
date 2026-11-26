import { describe, expect, it } from 'vitest';
import { fallbackModel, planClaudeRun } from '../src/main/guard';
import type { ProfileConfigType } from '../src/main/config';
import type { CreatureType } from '@shared/types';

const profile = {
  vault: '/nonexistent/vault',
  guard: { fullAutoMaxMinutes: 45, fullAutoMaxPlanUsage: 0.85, fullAutoWorktree: true, fullAutoMaxBudgetUsd: 5, alwaysDeny: [] },
  session: { autocompactTokens: 120_000, idleResetMinutes: 60, idleResetMinTokens: 40_000, fallbackModel: 'sonnet' },
} as unknown as ProfileConfigType;

const creature = {
  id: 'scout', name: 'Scout', role: 'r', blurb: '', engine: 'claude', autonomy: 'full-auto', effort: 'medium',
  dir: '/nonexistent/creature', addDirs: [], brain: [], skills: [], tools: { allow: ['Read'], ask: [], deny: [] },
} as unknown as CreatureType;

const bridge = { serverScript: 's', nodeBinary: 'n', port: 1, token: 't', questId: 'q' };
const plan = (supports?: (flag: string) => boolean) =>
  planClaudeRun({ creature, profile, systemPrompt: 'hi', bridge, questId: 'quest-1234', supports, sessionName: 'Scout · Main' }).args;

describe('planClaudeRun', () => {
  it('passes the token-saving flags on a current CLI', () => {
    const args = plan();
    expect(args).toEqual(expect.arrayContaining(['--autocompact', '120000', '--effort', 'medium', '--fallback-model', 'sonnet', '--name', 'Scout · Main', '--max-budget-usd', '5', '--exclude-dynamic-system-prompt-sections']));
  });

  it('drops options an older CLI does not know, so the run still starts', () => {
    const args = plan(() => false);
    ['--autocompact', '--effort', '--fallback-model', '--name', '--max-budget-usd', '--exclude-dynamic-system-prompt-sections'].forEach((flag) => expect(args).not.toContain(flag));
    expect(args).toContain('--append-system-prompt');
  });
});

describe('creature limits', () => {
  const limited = { ...creature, tools: { allow: ['Read'], ask: ['Bash(git commit:*)'], deny: ['Write'] } } as unknown as CreatureType;
  const argsFor = (askBeyondLimits: boolean, supports?: (flag: string) => boolean, unattended?: boolean) =>
    planClaudeRun({
      creature: limited,
      profile: { ...profile, guard: { ...profile.guard, alwaysDeny: ['Bash(sudo:*)'], askBeyondLimits } } as unknown as ProfileConfigType,
      systemPrompt: 'hi', bridge, questId: 'quest-1234', supports, unattended,
    }).args;
  const askRules = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]).permissions.ask;
  const denyRules = (args: string[]) => args.slice(args.indexOf('--disallowedTools') + 1).filter((arg, index, rest) => !rest.slice(0, index + 1).includes('--settings') && rest[index - 1] !== '--settings');

  it('refuses what the creature denies by default, and still asks for its ask rules', () => {
    const args = argsFor(false);
    expect(denyRules(args)).toEqual(['Bash(sudo:*)', 'Write']);
    expect(askRules(args)).toEqual(['Bash(git commit:*)']);
  });

  it('asks instead of refusing anything when the profile says so', () => {
    const args = argsFor(true);
    expect(args).not.toContain('--disallowedTools');
    expect(askRules(args)).toEqual(['Bash(git commit:*)', 'Bash(sudo:*)', 'Write']);
  });

  it('keeps refusing for an unattended run, since nobody can answer the approval', () => {
    const args = argsFor(true, undefined, true);
    expect(denyRules(args)).toEqual(['Bash(sudo:*)', 'Write']);
    expect(askRules(args)).toEqual(['Bash(git commit:*)']);
  });

  it('keeps refusing on a CLI that cannot take ask rules', () => {
    const args = argsFor(true, () => false);
    expect(denyRules(args)).toEqual(['Bash(sudo:*)', 'Write']);
    expect(args).not.toContain('--settings');
  });
});

describe('git push', () => {
  const push = ['Bash(git push:*)', 'Bash(git push)'];
  const argsFor = (autonomy: string, options: { supports?: (flag: string) => boolean; unattended?: boolean } = {}) =>
    planClaudeRun({
      creature: { ...creature, autonomy } as unknown as CreatureType,
      profile: { ...profile, guard: { ...profile.guard, alwaysDeny: ['Bash(git push --force:*)'], alwaysAsk: push } } as unknown as ProfileConfigType,
      systemPrompt: 'hi', bridge, questId: 'quest-1234', ...options,
    }).args;
  const askRules = (args: string[]) => (args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]).permissions.ask : []);
  const denied = (args: string[]) => args.slice(args.indexOf('--disallowedTools') + 1, args.includes('--settings') ? args.indexOf('--settings') : undefined);

  it('asks before a push instead of refusing it, so a creature can open a PR', () => {
    const args = argsFor('full-auto');
    expect(askRules(args)).toEqual(push);
    expect(denied(args)).toEqual(['Bash(git push --force:*)']);
  });

  it('refuses a push when nobody is there to approve it', () => {
    const args = argsFor('ask', { unattended: true });
    expect(denied(args)).toEqual(expect.arrayContaining(push));
  });

  it('refuses a push in full auto on a CLI that cannot take ask rules', () => {
    expect(denied(argsFor('full-auto', { supports: () => false }))).toEqual(expect.arrayContaining(push));
  });

  it('leaves a push to the approval card in ask mode on an older CLI', () => {
    const args = argsFor('ask', { supports: () => false });
    expect(denied(args)).toEqual(['Bash(git push --force:*)']);
  });
});

describe('full GitHub', () => {
  const argsFor = (github: boolean) =>
    planClaudeRun({
      creature: { ...creature, autonomy: 'auto-edit', github, tools: { allow: ['Read'], ask: ['Bash(gh pr create:*)'], deny: ['Bash(git commit:*)', 'Write'] } } as unknown as CreatureType,
      profile: { ...profile, guard: { ...profile.guard, alwaysDeny: ['Bash(git push --force:*)', 'Bash(git reset --hard:*)', 'Bash(git merge:*)', 'Bash(sudo:*)'], alwaysAsk: ['Bash(git push:*)'] } } as unknown as ProfileConfigType,
      systemPrompt: 'hi', bridge, questId: 'quest-1234',
    }).args;
  const after = (args: string[], flag: string) => {
    const start = args.indexOf(flag) + 1;
    const end = args.findIndex((arg, index) => index >= start && arg.startsWith('--'));
    return args.slice(start, end === -1 ? undefined : end);
  };
  const askRules = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]).permissions.ask;

  it('runs git and gh without asking, but keeps destructive commands blocked', () => {
    const args = argsFor(true);
    expect(after(args, '--allowedTools')).toEqual(expect.arrayContaining(['Bash(git:*)', 'Bash(gh:*)']));
    expect(after(args, '--disallowedTools')).toEqual(['Bash(git push --force:*)', 'Bash(git reset --hard:*)', 'Bash(sudo:*)', 'Write']);
    expect(args.includes('--settings') ? askRules(args) : []).toEqual([]);
  });

  it('changes nothing when off', () => {
    const args = argsFor(false);
    expect(after(args, '--allowedTools')).not.toContain('Bash(git:*)');
    expect(after(args, '--disallowedTools')).toContain('Bash(git commit:*)');
    expect(askRules(args)).toEqual(['Bash(gh pr create:*)', 'Bash(git push:*)']);
  });
});

describe('fallbackModel', () => {
  it('falls back to the lighter model only from heavier ones', () => {
    expect(fallbackModel(undefined, 'sonnet')).toBe('sonnet');
    expect(fallbackModel('opus', 'sonnet')).toBe('sonnet');
    expect(fallbackModel('claude-sonnet-5-5', 'sonnet')).toBeUndefined();
    expect(fallbackModel('haiku', 'sonnet')).toBeUndefined();
    expect(fallbackModel('opus', '')).toBeUndefined();
  });
});
