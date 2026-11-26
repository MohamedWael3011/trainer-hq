import { useEffect, useMemo, useState } from 'react';
import { Autonomy, CLAUDE_MODELS, EngineAdapter, type AutonomyType, type EngineAdapterType } from '@shared/constants';
import type { AppStateType, CreatureType } from '@shared/types';
import { AUTONOMY_INFO } from './format';

export type ModelChoiceType = { id: string; label: string; desc?: string };
export type ModelFamilyType = {
  name: string;
  optionLabel?: string;
  desc?: string;
  cost?: string;
  variants: { id: string; effort: string }[];
};

// "Gemini 4 Argon (High)" -> family "Gemini 4 Argon", effort "High".
const EFFORT_LABEL = /^(.*?)\s*\(([^)]+)\)\s*$/;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

const familyHint = (name: string): { desc: string; cost: string; optionLabel: string } => {
  const lower = name.toLowerCase();
  if (lower.includes('fable')) {
    return { desc: 'Most capable · uses your plan fastest', cost: 'Highest quota use', optionLabel: `${name} · most capable, uses quota fastest` };
  }
  if (lower.includes('opus')) {
    return { desc: 'Deep reasoning · heavy quota use', cost: 'High quota use', optionLabel: `${name} · deep reasoning, high quota use` };
  }
  if (lower.includes('argon') || lower.includes('pro')) {
    return { desc: 'Strong coding & reasoning', cost: 'Medium-high quota use', optionLabel: `${name} · strong reasoning` };
  }
  if (lower.includes('sonnet')) {
    return { desc: 'Balanced speed and smarts', cost: 'Medium quota use', optionLabel: `${name} · balanced` };
  }
  if (lower.includes('flash') || lower.includes('haiku') || lower.includes('lite')) {
    return { desc: 'Fastest · lightest on quota', cost: 'Cheapest', optionLabel: `${name} · fastest, cheapest` };
  }
  return { desc: 'General purpose model', cost: 'Standard quota use', optionLabel: name };
};

export const adapterOf = (state: AppStateType, engine: string): EngineAdapterType =>
  state.engineAdapters?.[engine] ?? (engine === 'claude' ? EngineAdapter.CLAUDE : EngineAdapter.CLI);

const toFamilies = (models: ModelChoiceType[]): ModelFamilyType[] => {
  const families = new Map<string, ModelFamilyType>();
  models.forEach((model) => {
    const match = EFFORT_LABEL.exec(model.label);
    const name = match ? match[1] : model.label;
    const hint = familyHint(name);
    const family = families.get(name) ?? { name, ...hint, variants: [] };
    family.variants.push({ id: model.id, effort: match ? match[2] : '' });
    families.set(name, family);
  });
  const rank = (effort: string): number => EFFORT_ORDER.indexOf(effort.toLowerCase());
  families.forEach((family) => family.variants.sort((a, b) => rank(a.effort) - rank(b.effort)));
  return [...families.values()];
};

// Prefer the medium variant when switching to a family.
export const defaultVariant = (family: ModelFamilyType): string =>
  (family.variants.find((variant) => variant.effort.toLowerCase() === 'medium') ?? family.variants[0]).id;

// "claude-fable-5-2" -> "Fable 5.2", "claude-opus-5-5[1m]" -> "Opus 5.5".
export const prettyModel = (id: string): string => {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/i.exec(id.replace(/\[.*\]$/, ''));
  if (!match) return id;
  const family = match[1].charAt(0).toUpperCase() + match[1].slice(1);
  return `${family} ${match[2]}${match[3] ? `.${match[3]}` : ''}`;
};

// The version a Claude choice ran on last time, e.g. "Fable 5.2" for the "fable" alias.
const nowRunning = (resolvedModels: Record<string, string> | undefined, id: string): string | undefined => {
  const resolved = resolvedModels?.[id];
  return resolved && resolved !== id ? prettyModel(resolved) : undefined;
};

export const resolvedLabel = (state: AppStateType, id: string): string | undefined => nowRunning(state.resolvedModels, id);

const claudeFamilies = (resolvedModels: Record<string, string> | undefined): ModelFamilyType[] => CLAUDE_MODELS.filter((model) => model.id).map((model) => {
  const now = nowRunning(resolvedModels, model.id);
  return {
    name: model.label,
    optionLabel: now ? `${model.optionLabel} (now ${now})` : model.optionLabel,
    desc: model.desc,
    cost: model.cost,
    variants: [{ id: model.id, effort: '' }],
  };
});

// Everything a model picker needs for one creature, whatever its engine.
export const useModelChoices = (state: AppStateType, creature: CreatureType | undefined) => {
  const engine = creature?.engine ?? '';
  const adapter = adapterOf(state, engine);
  const [listed, setListed] = useState<ModelChoiceType[] | null>(null);
  useEffect(() => {
    let live = true;
    setListed(null);
    if (!engine || adapter === EngineAdapter.CLAUDE) return undefined;
    void window.hq.engineModels(engine).then((models) => { if (live) setListed(models); }).catch(() => undefined);
    return () => { live = false; };
  }, [engine, adapter]);

  const resolved = state.resolvedModels;
  const families = useMemo(() => (adapter === EngineAdapter.CLAUDE ? claudeFamilies(resolved) : toFamilies(listed ?? [])), [adapter, listed, resolved]);
  const current = creature?.model ?? '';
  const family = families.find((entry) => entry.variants.some((variant) => variant.id === current));
  return {
    adapter,
    families,
    current,
    family,
    loading: adapter !== EngineAdapter.CLAUDE && listed === null,
    // CLI engines we can't query get no picker.
    supported: adapter === EngineAdapter.CLAUDE || families.length > 0,
    custom: !!current && !family,
  };
};

type AutonomyTextType = { label: string; desc: string; mode: string };

// What each autonomy level really does depends on the engine; don't show Claude's modes for others.
export const autonomyText = (level: AutonomyType, adapter: EngineAdapterType): AutonomyTextType => {
  const base = AUTONOMY_INFO[level];
  if (adapter === EngineAdapter.CLAUDE) return { label: base.label, desc: base.desc, mode: base.mode };
  if (adapter === EngineAdapter.ANTIGRAVITY) {
    const byLevel: Record<AutonomyType, AutonomyTextType> = {
      [Autonomy.ASK]: { label: 'Read-only', desc: 'Antigravity can\'t ask from the background, so edits and commands are blocked.', mode: 'no flags' },
      [Autonomy.AUTO_EDIT]: { label: base.label, desc: 'Edits files freely. Commands that need permission are blocked.', mode: '--mode accept-edits' },
      [Autonomy.FULL_AUTO]: { label: base.label, desc: 'No approvals at all. Trainer HQ\'s deny list and worktrees don\'t apply.', mode: '--dangerously-skip-permissions' },
    };
    return byLevel[level];
  }
  return { label: base.label, desc: 'This CLI runs with its own permission defaults. Full auto only adds the time limit.', mode: 'engine defaults' };
};
