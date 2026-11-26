import type { QuestEventType, QuestLiveType, QuestUsageType, UsageType } from '@shared/types';

// An image sent inside the message itself, the way pasting a screenshot into Claude Code does.
export type InlineImageType = { mediaType: string; data: string };

export type RunOutcomeType = {
  ok: boolean;
  resultText: string;
  error?: string;
  usageLimited: boolean;
  cancelled: boolean;
  timedOut: boolean;
  usage?: QuestUsageType;
  compactLoop?: boolean;
};

export type RunHandleType = {
  cancel: () => void;
  done: Promise<RunOutcomeType>;
  // Hand a follow-up message to the running engine. Returns false when it can't take more input.
  send?: (text: string, images?: InlineImageType[]) => boolean;
};

export type RunCallbacksType = {
  onEvent: (event: Omit<QuestEventType, 'at'>) => void;
  onSession?: (sessionId: string) => void;
  onUsage?: (usage: UsageType) => void;
  onQuestUsage?: (usage: QuestUsageType) => void;
  onLive?: (live: QuestLiveType) => void;
  // The slash commands and skills this run can use, from Claude Code's init message.
  onCommands?: (names: string[]) => void;
  // Text a tool returned (its own or a helper's), scanned for files the run produced.
  onToolOutput?: (text: string) => void;
  onToolUse?: (name: string, input: Record<string, unknown>) => void;
  // A tool call's result, matched to its step by the tool_use id the step was logged with.
  onToolResult?: (toolId: string, output: string, failed: boolean) => void;
  // The model the CLI actually runs (an alias like "fable" resolves to the newest version).
  onModel?: (resolved: string) => void;
};
