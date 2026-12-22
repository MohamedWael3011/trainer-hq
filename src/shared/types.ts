import type {
  AttachmentKindType,
  CommandKindType,
  ContextOptionType,
  NoteFlagType,
  ScheduleCadenceType,
  ThreadKindType,
  EngineAdapterType,
  LabJobKindType,
  LabJobStatusType,
  LabLangType,
  LabSchemeType,
  AutonomyType,
  DaycareModeType,
  DaycareActionType,
  DecisionType,
  EventKindType,
  QuestKindType,
  QuestStatusType,
  ReviewFileStatusType,
  ReviewVerdictType,
} from './constants';

export type CreatureToolsType = {
  allow: string[];
  ask: string[];
  deny: string[];
};

export type CreatureType = {
  id: string;
  no: number;
  name: string;
  role: string;
  blurb: string;
  types: string[];
  sprite: string;
  engine: string;
  model?: string;
  // Claude effort (low, medium, high, xhigh, max). Unset uses the user's own Claude Code default.
  effort?: string;
  cwd?: string;
  addDirs: string[];
  brain: string[];
  skills: string[];
  tools: CreatureToolsType;
  autonomy: AutonomyType;
  learnsInto: string;
  learnsReview: boolean;
  dir: string;
  artifacts: boolean;
  slashCommands: boolean;
  connectors: boolean;
  // Full git and GitHub: commits, pushes and PRs run without asking (force pushes and hard resets stay blocked).
  github: boolean;
  weeklyBudgetUsd?: number;
};

export type QuestEventType = {
  kind: EventKindType;
  text: string;
  at: number;
  // Tool steps: the full call (a command, or an edit as a diff), shown when the row is expanded.
  detail?: string;
  diff?: boolean;
  // The file a tool step read or changed, so the row can open it in an editor.
  file?: string;
  toolId?: string;
  // What the tool returned, trimmed; filled in when the result comes back.
  output?: string;
  failed?: boolean;
};

export type QuestUsageType = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  model?: string;
  // Size of the conversation on the last API call: what the next message has to resend.
  contextTokens?: number;
  baseTokens?: number;
  compactions?: number;
};

// A newer build is on GitHub than the one running.
export type UpdateInfoType = {
  behindBy: number;
  branch: string;
  latestSha: string;
  latestMessage: string;
  compareUrl: string;
  // The checkout this app was built from, so "Update" can pull and reinstall there.
  sourceDir: string;
};

// What a running quest is doing right now. Streamed on its own channel, never persisted.
export type LivePhaseType = 'starting' | 'thinking' | 'writing' | 'tool' | 'compacting';

export type QuestLiveType = {
  phase: LivePhaseType;
  // Output tokens so far this run, counted like the terminal's "↓ 12.4k tokens".
  outputTokens: number;
  // The reply being written, before its message is complete.
  draft: string;
  tool?: string;
  // Helper agents (Claude Code subagents) still running.
  agents: string[];
};

export type QuestType = {
  id: string;
  creatureId: string;
  kind: QuestKindType;
  title: string;
  status: QuestStatusType;
  startedAt: number;
  endedAt?: number;
  events: QuestEventType[];
  sessionId?: string;
  cwd?: string;
  parentId?: string;
  askedBy?: string;
  threadId?: string;
  usage?: QuestUsageType;
  // The run started a new Claude Code session, so its first turn paid the one-time setup.
  freshSession?: boolean;
  // Files outside the vault the run edited or wrote, for the review inbox.
  changedFiles?: string[];
  review?: ReviewVerdictType;
};

export type ReviewFileType = {
  path: string;
  repo?: string;
  status: ReviewFileStatusType;
  diff: string;
  truncated: boolean;
};

export type ReviewDecisionType = {
  questId: string;
  verdict: ReviewVerdictType;
};

export type ThreadType = {
  id: string;
  creatureId: string;
  title: string;
  repo?: string;
  cwd?: string;
  branch?: string;
  pr?: string;
  worktree?: string;
  note?: string;
  recap?: string;
  adoptedFrom?: string;
  kind?: ThreadKindType;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  archivedAt?: number;
};

export type ThreadCreateRequestType = {
  creatureId: string;
  title: string;
  repo?: string;
  branch?: string;
  pr?: string;
  worktree: boolean;
};

// A question Claude asks with AskUserQuestion, shown as a form instead of an allow/deny card.
export type QuestionOptionType = {
  label: string;
  description?: string;
};

export type QuestionType = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOptionType[];
};

export type ApprovalType = {
  id: string;
  questId: string;
  creatureId: string;
  toolName: string;
  summary: string;
  at: number;
  questions?: QuestionType[];
};

export type DaycareNoteType = {
  id: string;
  creatureId: string;
  target: string;
  source: string;
  body: string;
};

export type ProfileSummaryType = {
  id: string;
  name: string;
  vault: string;
};

export type StatsType = {
  questsDone: number;
  notesLearned: number;
  sessionsByDay: number[];
};

export type UsageType = {
  status: string;
  fiveHour?: number;
  sevenDay?: number;
  resetsAt?: number;
  updatedAt: number;
  // When the 5-hour window runs out at the current pace, if that comes before it resets.
  hitsLimitAt?: number;
};

export type DockSizeType = {
  width: number;
  height: number;
};

export type AuthStatusType = {
  loggedIn: boolean;
  email?: string;
  plan?: string;
  method?: string;
  expiresAt?: number;
  checkedAt: number;
  error?: string;
};

export type UiStateType = {
  dockHidden: boolean;
  dockSize: DockSizeType;
  onboarded: boolean;
  // Which display the notch and dock sit on: a display id, or 0 for the main display (menu bar).
  notchDisplay: number;
  dockDisplay: number;
};

export type DisplayInfoType = {
  id: number;
  label: string;
  main: boolean;
  width: number;
  height: number;
};

export type AppStateType = {
  profile: ProfileSummaryType;
  profiles: ProfileSummaryType[];
  creatures: CreatureType[];
  quests: QuestType[];
  threads: ThreadType[];
  approvals: ApprovalType[];
  daycare: DaycareNoteType[];
  repos: string[];
  engines: string[];
  engineAdapters: Record<string, EngineAdapterType>;
  // What each Claude model choice ran on last ("fable" -> "claude-fable-5-2"), keyed by the id picked ('' = CLI default).
  resolvedModels?: Record<string, string>;
  spriteRev: Record<string, number>;
  stats: StatsType;
  usage?: UsageType;
  // While set, Claude runs use the backup account until the main one resets at this time.
  backupAccountUntil?: number;
  ui: UiStateType;
  labEnabled: boolean;
  auth?: AuthStatusType;
  update?: UpdateInfoType;
  held: HeldChatType[];
  queued: QueuedChatType[];
  asides: AsideType[];
  errors: string[];
  usageReport: UsageReportType;
  terminalSessions: TerminalSessionType[];
  schedules: ScheduleType[];
};

// A slash command or skill a creature can run, for the composer's suggestions and the chat log.
export type CommandInfoType = {
  name: string;
  description: string;
  kind: CommandKindType;
  prompt?: string;
};

// A /btw side question: answered from a fork of the chat, so it never joins the chat or interrupts the reply.
export type AsideType = {
  id: string;
  creatureId: string;
  threadId?: string;
  question: string;
  answer?: string;
  error?: string;
};

// Messages sent while a creature works that wait for its reply to finish.
export type QueuedChatType = {
  creatureId: string;
  threadId?: string;
  texts: string[];
};

// Chat messages waiting for the plan usage limit to reset.
export type HeldChatType = {
  creatureId: string;
  threadId?: string;
  questId: string;
  resumeAt: number;
  count: number;
};

export type NotchMetricsType = {
  barHeight: number;
  hasNotch: boolean;
  notchWidth: number;
  pillWidth: number;
  panelWidth: number;
  panelHeight: number;
};

export type HatchRequestType = {
  prompt: string;
  repos: string[];
  engine: string;
  autonomy: AutonomyType;
};

export type ChatRequestType = {
  creatureId: string;
  text: string;
  attachments?: string[];
  threadId?: string;
  // Sent by a recurring quest with nobody watching: limits are refused, never turned into approvals.
  unattended?: boolean;
};

export type AttachmentInfoType = {
  path: string;
  name: string;
  kind: AttachmentKindType;
  skillName?: string;
};

export type LabRunType = {
  id: string;
  at: number;
  shots: string[];
};

export type LabWorkspaceType = {
  id: string;
  path: string;
  commit: string;
  ref: string;
  ready: boolean;
  slim: boolean;
  inUse: boolean;
  flows: string[];
  server: { running: boolean; port: number; pid?: number };
  runs: LabRunType[];
};

export type LabJobType = {
  id: string;
  kind: LabJobKindType;
  workspaceId: string;
  label: string;
  status: LabJobStatusType;
  lines: string[];
  startedAt: number;
  endedAt?: number;
};

export type LabStateType = {
  enabled: boolean;
  title: string;
  now: string;
  tz: string;
  home: string;
  skillReady: boolean;
  workspaces: LabWorkspaceType[];
  jobs: LabJobType[];
  examples?: string[];
};

export type LabShootRequestType = {
  workspaceId: string;
  flow: string;
  devices: string;
  lang: LabLangType;
  colorScheme: LabSchemeType;
  now?: string;
  tz?: string;
};

export type ProfileSettingsType = {
  name: string;
  vault: string;
  claudeConfigDir: string;
  limitFallbackConfigDir: string;
  repos: { name: string; path: string }[];
  engines: { name: string; adapter: EngineAdapterType; bin: string; args: string[] }[];
  guard: { maxMinutes: number; maxPlanUsage: number; worktree: boolean; alwaysDeny: string[]; builtInDeny: string[]; askBeyondLimits: boolean };
  daycare: { mode: DaycareModeType; autoApproveFullAuto: boolean };
  env: { key: string; value: string }[];
  lab: {
    enabled: boolean;
    title: string;
    home: string;
    skill: string;
    examples: string;
    markerFile: string;
    refFile: string;
    serverScript: string;
    readyPath: string;
    port: number;
    now: string;
    tz: string;
  };
};

export type PrerequisiteType = {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  required: boolean;
};

export type ProfileCreateRequestType = {
  name: string;
  vault: string;
  claudeConfigDir?: string;
};

export type SkillInstallRequestType = {
  path: string;
  creatureId?: string;
};

export type ApprovalDecisionType = {
  id: string;
  decision: DecisionType;
  // For a question: the answer to each, keyed by the question's text.
  answers?: Record<string, string>;
};

export type DaycareDecisionType = {
  id: string;
  action: DaycareActionType;
};

export type CreatureUsageType = {
  creatureId: string;
  quests: number;
  handoffs: number;
  freshTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  compactions: number;
  freshSessions: number;
  coldResets: number;
  weekCostUsd: number;
  weeklyBudgetUsd?: number;
};

export type UsageDayType = {
  day: string;
  costUsd: number;
  tokens: number;
};

export type UsageReportType = {
  days: number;
  creatures: CreatureUsageType[];
  byDay: UsageDayType[];
};

export type TerminalSessionType = {
  sessionId: string;
  cwd: string;
  project: string;
  title: string;
  contextTokens: number;
  lastActiveAt: number;
  large: boolean;
  cold: boolean;
};

export type SessionAdoptRequestType = {
  sessionId: string;
  creatureId: string;
};

export type ScheduleType = {
  id: string;
  creatureId: string;
  threadId?: string;
  prompt: string;
  cadence: ScheduleCadenceType;
  hour: number;
  minute: number;
  weekday: number;
  enabled: boolean;
  lastRunAt?: number;
  nextRunAt: number;
};

export type ScheduleSaveRequestType = {
  id?: string;
  creatureId: string;
  threadId?: string;
  prompt: string;
  cadence: ScheduleCadenceType;
  hour: number;
  minute: number;
  weekday: number;
  enabled: boolean;
};

export type BrainNoteHealthType = {
  path: string;
  label: string;
  bytes: number;
  updatedAt: number;
  reads: number;
  lastReadAt?: number;
  flags: NoteFlagType[];
};

export type BrainHealthType = {
  trackedSince: number;
  notes: BrainNoteHealthType[];
};

export type CreatureContextRequestType = {
  creatureId: string;
  option: ContextOptionType;
  enabled: boolean;
};
