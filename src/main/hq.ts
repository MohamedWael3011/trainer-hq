import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import {
  AUTO_MODEL,
  Autonomy,
  ScheduleCadence,
  type ScheduleCadenceType,
  ThreadKind,
  ContextOption,
  MAX_HANDOFF_DEPTH,
  DaycareAction,
  DaycareMode,
  EngineAdapter,
  EventKind,
  QuestKind,
  QuestStatus,
  ReviewVerdict,
  type AutonomyType,
  type QuestKindType,
} from '@shared/constants';
import type {
  CommandInfoType,
  UpdateInfoType,
  QuestLiveType,
  AppStateType,
  AuthStatusType,
  ApprovalDecisionType,
  AsideType,
  ChatRequestType,
  CreatureType,
  DaycareDecisionType,
  HatchRequestType,
  DockSizeType,
  ProfileCreateRequestType,
  ProfileSettingsType,
  PrerequisiteType,
  ProfileSummaryType,
  QuestUsageType,
  SkillInstallRequestType,
  ThreadCreateRequestType,
  ThreadType,
  UsageType,
  BrainHealthType,
  CreatureContextRequestType,
  ScheduleSaveRequestType,
  ScheduleType,
  SessionAdoptRequestType,
  TerminalSessionType,
  ReviewDecisionType,
  ReviewFileType,
} from '@shared/types';
import { ApprovalBroker, type AskRequestType, type ScheduleToolRequestType } from './approvals';
import { attachmentDirs, detectPaths, inlineImages, installSkill, prepareAttachments } from './attachments';
import { checkAuth, openLoginTerminal, openSessionTerminal, runInTerminal } from './auth';
import { googleCloudSignedIn } from './cloudAuth';
import { GOOGLE_CLOUD_EXPIRED_NOTE, SIGN_IN_COMMAND, isSignInKind } from '@shared/signIn';
import { checkForUpdate } from './updates';
import { forecastLimitAt, limitResetAt, type UsageSampleType } from './limits';
import { describeCommands } from './commands';
import { newOutputs, pathsInText } from './outputs';
import { claudeFlagSupport, resetFlagSupport } from './engines/claudeFlags';
import { brainFiles, buildSystemPrompt, inlinedNotePaths } from './brain';
import { downscaleImage } from './images';
import { BUDGET_DAYS, UsageLedger } from './ledger';
import { NoteReadLog } from './noteReads';
import { isLightModel, resolveModel } from './routing';
import { gitGuidance } from './git';
import { ScheduleStore } from './schedules';
import { discardFiles, editedPath, reviewFiles } from './review';
import { scanTerminalSessions, terminalSessionRecap } from './sessionWatch';
import { listTemplates, seedTemplates } from './templates';
import { INTERRUPTED_RESUME_MAX_TOKENS, claudeDirEnv, addProfile, loadProfileConfig, loadProfiles, setActiveProfile, type ProfileConfigType } from './config';
import { approveNote, buildProposalPrompt, dismissNote, inlineProposals, listDaycare, parseProposals, worthReviewing, writeProposals, type ProposalType } from './daycare';
import { runClaude } from './engines/claude';
import { runCli } from './engines/cli';
import type { RunHandleType } from './engines/types';
import { planClaudeRun, sessionContextFromLog, type RunContextType } from './guard';
import { buildHatchPrompt, hatcheryCreature } from './hatchery';
import { resourcesDir } from './paths';
import { QuestStore } from './quests';
import { ThreadStore, threadKey, threadTitle } from './threads';
import { Lab } from './lab';
import { readSettings, writeSettings } from './settings';
import { checkPrerequisites } from './prereqs';
import { loadCreatures, updateCreatureFile, watchVault } from './registry';
import { clearOverride, resolveSprite, setOverride } from './sprites';
import { loadUi, saveUi } from './ui';
import { listAntigravityModels, planAntigravityArgs, runAntigravity } from './engines/antigravity';

const AGY_SESSION_PREFIX = 'agy:';
const NOTE_TOOLS = new Set(['Read', 'Grep']);
const CONTEXT_OPTION_IDS = Object.values(ContextOption) as string[];
const SESSION_WATCH_MS = 60_000;
const USAGE_SAMPLES_KEPT = 200;
// Sessions made on the backup account are tagged, since the main account cannot resume them.
const BACKUP_SESSION_PREFIX = 'backup:';
// When a limit message gives no reset time, try the main account again after this long.
const UNKNOWN_RESET_MS = 60 * 60_000;
const SCHEDULE_TICK_MS = 30_000;
const DEFAULT_COLD_MINUTES = 60;
const TOKENS_PER_K = 1000;
const AGY_RESET_MIN_TOKENS = 40_000;
const BASH_OUTPUT_CHARS = '16000';
const MAIN_CHAT_TITLE = 'Main';
const RECURRING_THREAD_TITLE = 'Recurring quest';
const SCHEDULE_TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export type NudgeType = {
  title: string;
  body: string;
};

type SeenSessionType = {
  large: boolean;
  cold: boolean;
};

type HeldEntryType = {
  creatureId: string;
  threadId?: string;
  resumeAt: number;
  questId: string;
  requests: ChatRequestType[];
};

const clockLabel = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const DAYCARE_MODEL = 'haiku';
const GOOGLE_CLOUD_TOOL = /\b(?:bq|gcloud)\b/;

const usesGoogleCloud = (creature: CreatureType): boolean =>
  [...creature.tools.allow, ...creature.tools.ask].some((rule) => GOOGLE_CLOUD_TOOL.test(rule));

const STATE_THROTTLE_MS = 60;
// Live typing and token counts update many times a second; ~10 frames a second reads as smooth.
const LIVE_THROTTLE_MS = 100;
const HANDOFF_TIMEOUT_MS = 10 * 60_000;
const AUTH_REFRESH_MS = 10 * 60_000;
// GitHub allows 60 anonymous API calls an hour; a check every few hours is plenty.
const UPDATE_CHECK_MS = 3 * 60 * 60_000;
const UPDATE_FIRST_CHECK_MS = 20_000;
// Wait a little past the stated reset so the first retry doesn't land a moment too early.
const RESET_GRACE_MS = 60_000;
// setTimeout overflows past ~24.8 days.
const MAX_TIMER_MS = 2_147_483_647;
const AUTH_ERROR_PATTERN = /\/login|not logged in|unauthori[sz]ed|invalid api key|authentication|401/i;

const HEADLESS_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: '0',
  GH_PROMPT_DISABLED: '1',
  GIT_EDITOR: 'true',
  GIT_PAGER: 'cat',
  GH_PAGER: 'cat',
};

export class Hq {
  private profileId = '';
  private profile!: ProfileConfigType;
  private profiles: ProfileSummaryType[] = [];
  private creatures: CreatureType[] = [];
  private errors: string[] = [];
  private spriteRev: Record<string, number> = {};
  private usage: UsageType | undefined;
  // Recent 5-hour readings in the current window, for the forecast of when it runs out.
  private usageSamples: UsageSampleType[] = [];
  // While the main account is at its plan limit, Claude runs go to the backup account (limitFallbackConfigDir).
  private mainLimitedUntil = 0;
  private backupLimitedUntil = 0;
  private backupUsage: UsageType | undefined;
  private ui = loadUi();
  private auth: AuthStatusType | undefined;
  private authTimer: NodeJS.Timeout | undefined;
  private updateTimer: NodeJS.Timeout | undefined;
  private update: UpdateInfoType | undefined;
  private running = new Map<string, RunHandleType>();
  // The chat quest currently running per session, and messages waiting for it to finish.
  private liveChats = new Map<string, string>();
  private live: Record<string, QuestLiveType> = {};
  private liveListeners = new Set<(live: Record<string, QuestLiveType>) => void>();
  private liveTimer: NodeJS.Timeout | undefined;
  private chatQueue = new Map<string, ChatRequestType[]>();
  private asides = new Map<string, AsideType>();
  // Messages that hit the plan usage limit, per session, sent again once the limit resets.
  private held = new Map<string, HeldEntryType>();
  // What each creature's last Claude run said it can run, for slash-command suggestions.
  private commandNames = new Map<string, string[]>();
  // Files creatures produced, which the chat may load (see isOutput). Filled from quest events.
  private outputs: Set<string> | undefined;
  private heldTimer: NodeJS.Timeout | undefined;
  private usageTimer: NodeJS.Timeout | undefined;
  private stopWatching: (() => void) | undefined;
  private emitTimer: NodeJS.Timeout | undefined;
  private listeners = new Set<(state: AppStateType) => void>();
  private readonly quests = new QuestStore(() => this.emit());
  private readonly threads = new ThreadStore();
  private readonly ledger = new UsageLedger();
  private readonly noteReads = new NoteReadLog();
  private readonly schedules = new ScheduleStore();
  private terminalSessions: TerminalSessionType[] = [];
  private seenSessions = new Map<string, SeenSessionType>();
  private nudgeListeners = new Set<(nudge: NudgeType) => void>();
  private watchTimer: NodeJS.Timeout | undefined;
  private scheduleTimer: NodeJS.Timeout | undefined;
  readonly lab = new Lab(
    () => ({ config: this.profile.lab, env: this.profile.env }),
    () => this.emitLab(),
  );
  private labListeners = new Set<() => void>();

  onLab(listener: () => void): () => void {
    this.labListeners.add(listener);
    return () => this.labListeners.delete(listener);
  }

  private emitLab(): void {
    this.labListeners.forEach((listener) => listener());
  }
  private readonly approvals = new ApprovalBroker(
    (questId) => this.quests.get(questId)?.creatureId,
    () => this.onApprovalsChanged(),
    (request) => this.ask(request),
    (request) => this.scheduleFromCreature(request),
  );
  private depth = new Map<string, number>();
  private resolvedModels: Record<string, string> = {};

  async start(): Promise<void> {
    await this.approvals.start();
    this.loadProfile();
  }

  private loadProfile(): void {
    const file = loadProfiles();
    this.profileId = file.active;
    this.profiles = Object.entries(file.profiles).map(([id, entry]) => {
      const config = loadProfileConfig(entry.vault);
      return { id, name: config.name, vault: config.vault };
    });
    this.profile = loadProfileConfig(file.profiles[file.active].vault);
    this.quests.load(this.profileId);
    this.threads.load(this.profileId);
    this.ledger.load(this.profileId);
    this.noteReads.load(this.profileId);
    this.schedules.load(this.profileId);
    seedTemplates(this.profile.vault);
    this.seenSessions = new Map();
    this.refreshTerminalSessions();
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => this.refreshTerminalSessions(), SESSION_WATCH_MS);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.scheduleTimer = setInterval(() => this.runDueSchedules(), SCHEDULE_TICK_MS);
    this.outputs = undefined;
    this.held = new Map(Object.entries(this.quests.loadHeld<HeldEntryType>()));
    this.scheduleHeld();
    this.auth = undefined;
    this.reloadVault();
    this.lab.startAutoPrune();
    void this.refreshAuth();
    if (this.authTimer) clearInterval(this.authTimer);
    this.authTimer = setInterval(() => void this.refreshAuth(), AUTH_REFRESH_MS);
    this.stopWatching?.();
    this.stopWatching = watchVault(this.profile.vault, () => {
      this.profile = loadProfileConfig(this.profile.vault);
      this.reloadVault();
    });
  }

  private reloadVault(): void {
    const { creatures, errors } = loadCreatures(this.profile.vault);
    this.creatures = creatures;
    this.errors = errors;
    creatures.forEach((creature) => { this.spriteRev[creature.id] = (this.spriteRev[creature.id] ?? 0) + 1; });
    this.emit();
  }

  private notifiedApprovals = new Set<string>();

  private onApprovalsChanged(): void {
    // A run waiting on an approval looks stuck if the dashboard is closed, so say so.
    const pending = this.approvals.list();
    pending.filter((approval) => !this.notifiedApprovals.has(approval.id)).forEach((approval) => {
      const name = this.creatures.find((entry) => entry.id === approval.creatureId)?.name ?? 'A creature';
      this.nudge({ title: `${name} needs your OK`, body: approval.summary });
    });
    this.notifiedApprovals = new Set(pending.map((approval) => approval.id));
    this.quests.list()
      .filter((quest) => quest.status === QuestStatus.RUNNING || quest.status === QuestStatus.WAITING)
      .forEach((quest) => {
        this.quests.setStatus(quest.id, this.approvals.hasPendingForQuest(quest.id) ? QuestStatus.WAITING : QuestStatus.RUNNING);
      });
    this.emit();
  }

  getLive(): Record<string, QuestLiveType> {
    return this.live;
  }

  onLive(listener: (live: Record<string, QuestLiveType>) => void): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }

  private setLive(questId: string, value: QuestLiveType | undefined): void {
    if (value) this.live = { ...this.live, [questId]: value };
    else if (this.live[questId]) {
      const { [questId]: _removed, ...rest } = this.live;
      this.live = rest;
    } else return;
    if (this.liveTimer) return;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      this.liveListeners.forEach((listener) => listener(this.live));
    }, LIVE_THROTTLE_MS);
  }

  onState(listener: (state: AppStateType) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      const state = this.getState();
      this.listeners.forEach((listener) => listener(state));
    }, STATE_THROTTLE_MS);
  }

  getState(): AppStateType {
    return {
      profile: { id: this.profileId, name: this.profile.name, vault: this.profile.vault },
      profiles: this.profiles,
      creatures: this.creatures,
      quests: this.quests.listForState(),
      threads: this.threads.list(),
      approvals: this.approvals.list(),
      daycare: listDaycare(this.profile.vault),
      repos: Object.keys(this.profile.repos),
      engines: Object.keys(this.profile.engines),
      resolvedModels: this.resolvedModels,
      engineAdapters: Object.fromEntries(Object.entries(this.profile.engines).map(([name, engine]) => [name, engine.adapter])),
      spriteRev: this.spriteRev,
      stats: this.quests.stats(),
      usage: this.currentUsage(),
      backupAccountUntil: this.onBackupAccount() ? this.mainLimitedUntil : undefined,
      ui: this.ui,
      labEnabled: !!this.profile.lab,
      auth: this.auth,
      update: this.update,
      queued: Array.from(this.chatQueue.values()).filter((requests) => requests.length > 0).map((requests) => ({
        creatureId: requests[0].creatureId,
        threadId: requests[0].threadId,
        texts: requests.map((request) => request.text),
      })),
      asides: Array.from(this.asides.values()),
      held: Array.from(this.held.values()).map((entry) => ({
        creatureId: entry.creatureId,
        threadId: entry.threadId,
        questId: entry.questId,
        resumeAt: entry.resumeAt,
        count: entry.requests.length,
      })),
      errors: this.errors,
      usageReport: this.ledger.report(this.creatures),
      terminalSessions: this.terminalSessions,
      schedules: this.schedules.list(),
    };
  }

  spritePath(id: string): string {
    return resolveSprite(id, this.creatures, this.profile.spriteOverrides);
  }

  private creature(id: string): CreatureType {
    const creature = this.creatures.find((entry) => entry.id === id);
    if (!creature) throw new Error(`No creature with id "${id}" in this profile.`);
    return creature;
  }

  private onBackupAccount(now = Date.now()): boolean {
    return !!this.profile.limitFallbackConfigDir && this.mainLimitedUntil > now && this.backupLimitedUntil <= now;
  }

  private env(artifacts = true, helperModel = '', backup = false): NodeJS.ProcessEnv {
    // Headless Claude Code leaves out the Artifact tools unless this is set. Set it to 0 under
    // env: in profile.yaml to turn them off.
    const helpers: NodeJS.ProcessEnv = helperModel ? { CLAUDE_CODE_SUBAGENT_MODEL: helperModel, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } : {};
    const env: NodeJS.ProcessEnv = { CLAUDE_CODE_ARTIFACT: '1', BASH_MAX_OUTPUT_LENGTH: BASH_OUTPUT_CHARS, ...helpers, ...process.env, ...this.profile.env };
    // Runs have no terminal: a credential prompt, editor or pager would hang the chat with no way to answer.
    Object.entries(HEADLESS_GIT_ENV).forEach(([key, value]) => {
      if (!this.profile.env[key]) env[key] = value;
    });
    if (!artifacts) delete env.CLAUDE_CODE_ARTIFACT;
    delete env.ELECTRON_RUN_AS_NODE;
    const configDir = backup ? claudeDirEnv(this.profile.limitFallbackConfigDir) : this.profile.claudeConfigDir;
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
    else delete env.CLAUDE_CONFIG_DIR;
    return env;
  }

  private launch(creature: CreatureType, kind: QuestKindType, prompt: string, options: { resume: boolean; record: boolean; parentId?: string; askedBy?: string; recordText?: string; thread?: ThreadType; request?: ChatRequestType }): string {
    const thread = options.thread;
    if (thread?.cwd) creature = { ...creature, cwd: thread.cwd };
    const sessionKey = threadKey(creature.id, thread?.id);
    if (thread) this.threads.touch(thread.id);
    const engine = this.profile.engines[creature.engine] ?? this.profile.engines.claude;
    // A missing cwd makes spawn fail with a misleading "spawn claude ENOENT", so fall back to the vault.
    const cwd = creature.cwd && existsSync(creature.cwd) ? creature.cwd : this.profile.vault;
    const quest = this.quests.create(creature.id, kind, options.recordText ?? prompt, cwd, options.parentId, options.askedBy, thread?.id);
    if (options.record) this.quests.addEvent(quest.id, { kind: EventKind.USER, text: options.recordText ?? prompt });
    if (usesGoogleCloud(creature)) {
      void googleCloudSignedIn(this.env()).then((signedIn) => {
        if (!signedIn) this.quests.addEvent(quest.id, { kind: EventKind.SYSTEM, text: GOOGLE_CLOUD_EXPIRED_NOTE });
      });
    }
    const backup = engine.adapter === EngineAdapter.CLAUDE && this.onBackupAccount();
    const planUsage = (backup ? this.backupUsage : this.currentUsage())?.fiveHour ?? 0;
    // The plan-usage guard is about the Claude plan; other engines have their own quotas.
    if (engine.adapter === EngineAdapter.CLAUDE && creature.autonomy === Autonomy.FULL_AUTO && planUsage >= this.profile.guard.fullAutoMaxPlanUsage) {
      this.quests.addEvent(quest.id, {
        kind: EventKind.ERROR,
        text: `Not started: your 5-hour plan usage is at ${Math.round(planUsage * 100)}%, above the full-auto limit of ${Math.round(this.profile.guard.fullAutoMaxPlanUsage * 100)}%. Switch this creature to auto-edit or wait for the reset.`,
      });
      this.quests.setStatus(quest.id, QuestStatus.PAUSED);
      return quest.id;
    }
    const weeklyBudget = creature.weeklyBudgetUsd;
    const weekSpend = weeklyBudget ? this.ledger.spentSince(creature.id, BUDGET_DAYS) : 0;
    if (weeklyBudget && weekSpend >= weeklyBudget) {
      this.quests.addEvent(quest.id, {
        kind: EventKind.ERROR,
        text: `Not started: ${creature.name} has used $${weekSpend.toFixed(2)} of its $${weeklyBudget.toFixed(2)} weekly budget. Raise the budget in the Dex or wait for older days to roll off.`,
      });
      this.quests.setStatus(quest.id, QuestStatus.PAUSED);
      return quest.id;
    }
    const threadContext = thread
      ? `You are in the thread "${thread.title}". Work in ${thread.cwd ?? cwd}${thread.branch ? ` on branch ${thread.branch}` : ''}${thread.pr ? ` (PR ${thread.pr})` : ''}${thread.worktree ? '. This is an isolated git worktree just for this thread.' : '.'} Keep this thread focused on that work.`
      : '';
    // Claude and Antigravity session ids live in the same slot, so tag Antigravity's to keep them apart.
    let stored = options.resume ? this.quests.sessionFor(sessionKey) : undefined;
    let recapContext = '';
    const isCompact = /^\/compact\b/.test(prompt.trim());
    const hasSessions = engine.adapter === EngineAdapter.CLAUDE || engine.adapter === EngineAdapter.ANTIGRAVITY;
    // Claude and Antigravity can't resume each other's sessions, so a creature that switched engines starts over.
    const switchedEngine = !!stored && hasSessions && stored.startsWith(AGY_SESSION_PREFIX) !== (engine.adapter === EngineAdapter.ANTIGRAVITY);
    // Each Claude account keeps its own sessions, so moving to or from the backup account starts over too.
    const switchedAccount = !!stored && !switchedEngine && engine.adapter === EngineAdapter.CLAUDE && stored.startsWith(BACKUP_SESSION_PREFIX) !== backup;
    const switched = switchedEngine || switchedAccount;
    const cold = !!stored && hasSessions && !switched && !isCompact && this.isColdAndLarge(stored);
    if (stored && (switched || cold)) {
      // Either way, carry the last few exchanges over so the creature doesn't start from nothing.
      const recap = this.quests.recap(stored);
      this.quests.clearSession(sessionKey);
      stored = undefined;
      const why = switchedAccount ? 'ran on another Claude account' : switched ? 'was held by another engine' : 'was closed to save tokens (it was large and idle)';
      recapContext = recap
        ? `This chat continues an earlier conversation that ${why}. The last exchanges were:\n\n${recap}\n\nIf you need more than this, check your brain notes, git log or the files, or ask the user. Don't re-explore everything.`
        : '';
      this.quests.addEvent(quest.id, {
        kind: EventKind.SYSTEM,
        text: switchedAccount
          ? backup
            ? 'Continuing on your backup Claude account while the main one is at its plan limit. Started a fresh session there with a short recap.'
            : 'Back on your main Claude account now that its plan limit has reset. Started a fresh session with a short recap.'
          : switched
          ? 'Started a fresh session: this creature switched engines, and the old session can only be resumed by the engine that made it. A short recap was carried over.'
          : 'Started a fresh session: the previous one was large and idle, so resuming it would have resent the whole conversation. A short recap was carried over.',
      });
    }
    if (thread?.recap && !stored && !recapContext) {
      const origin = thread.kind === ThreadKind.RECURRING
        ? 'This thread runs a recurring quest, and each run starts a fresh session. The last exchanges from its previous run (or the chat that set it up) were'
        : 'This thread continues a Claude Code terminal session that had grown too large to keep resending. The last exchanges were';
      recapContext = `${origin}:\n\n${thread.recap}\n\nIf you need more than this, check your brain notes, git log or the files, or ask the user. Don't re-explore everything.`;
      this.threads.consumeRecap(thread.id);
    }
    const systemPrompt = buildSystemPrompt(creature, this.profile, this.creatures, [threadContext, gitGuidance(cwd, creature.github), recapContext].filter(Boolean).join('\n\n'));
    const agySession = stored?.startsWith(AGY_SESSION_PREFIX) ? stored.slice(AGY_SESSION_PREFIX.length) : undefined;
    const claudeSession = stored && !stored.startsWith(AGY_SESSION_PREFIX) ? stored.replace(BACKUP_SESSION_PREFIX, '') : undefined;
    const isClaudeEngine = engine.adapter === EngineAdapter.CLAUDE;
    const routedModel = isClaudeEngine
      ? resolveModel({
          model: creature.model,
          kind,
          prompt,
          lightModel: this.profile.session.lightModel,
          sessionModel: claudeSession ? this.quests.sessionActivity(claudeSession)?.model : undefined,
          resumed: !!claudeSession,
        })
      : { model: creature.model === AUTO_MODEL ? undefined : creature.model, routed: false };
    creature = { ...creature, model: routedModel.model };
    if (routedModel.routed && kind === QuestKind.CHAT) {
      this.quests.addEvent(quest.id, { kind: EventKind.SYSTEM, text: `Short lookup: answering on ${routedModel.model} to save plan use.` });
    }
    const context: RunContextType = {
      artifacts: creature.artifacts && kind !== QuestKind.HANDOFF,
      slashCommands: creature.slashCommands || prompt.trim().startsWith('/'),
      connectors: creature.connectors,
    };
    const recordOutputs = (text: string): void => {
      const paths = pathsInText(text);
      if (paths.length === 0) return;
      const shown = new Set((this.quests.get(quest.id)?.events ?? []).filter((event) => event.kind === EventKind.OUTPUT).map((event) => event.text));
      newOutputs(paths, quest.startedAt, [cwd, this.profile.vault])
        .filter((path) => !shown.has(path))
        .forEach((path) => {
          this.knownOutputs().add(path);
          this.quests.addEvent(quest.id, { kind: EventKind.OUTPUT, text: path });
        });
    };
    const callbacks = {
      onToolUse: (name: string, input: Record<string, unknown>) => {
        const edited = editedPath(name, input);
        // Brain notes go through Day Care; only work outside the vault is up for review.
        if (edited && !edited.startsWith(this.profile.vault)) this.quests.addChangedFile(quest.id, edited);
        if (!NOTE_TOOLS.has(name)) return;
        const target = input.file_path ?? input.path;
        if (typeof target === 'string' && target.startsWith(this.profile.vault)) this.noteReads.record(target);
      },
      onEvent: (event: { kind: (typeof EventKind)[keyof typeof EventKind]; text: string }) => {
        this.quests.addEvent(quest.id, event);
        // Files a creature only names in its reply (a link or path) get thumbnails too.
        if (event.kind === EventKind.TEXT) recordOutputs(event.text);
      },
      onSession: (sessionId: string) => this.quests.setSession(quest.id, engine.adapter === EngineAdapter.ANTIGRAVITY ? `${AGY_SESSION_PREFIX}${sessionId}` : backup ? `${BACKUP_SESSION_PREFIX}${sessionId}` : sessionId),
      onQuestUsage: (questUsage: QuestUsageType) => this.quests.setUsage(quest.id, questUsage),
      onToolResult: (toolId: string, output: string, failed: boolean) => this.quests.setToolOutput(quest.id, toolId, output, failed),
      onModel: (resolved: string) => {
        // Aliases follow the newest model, so remember what each one runs today for the model picker.
        const requested = creature.model ?? '';
        if (this.resolvedModels[requested] === resolved) return;
        this.resolvedModels = { ...this.resolvedModels, [requested]: resolved };
        this.emit();
      },
      onLive: (live: QuestLiveType) => this.setLive(quest.id, live),
      onCommands: (names: string[]) => this.commandNames.set(creature.id, names),
      onToolOutput: recordOutputs,
      onUsage: (usage: UsageType) => {
        if (backup) {
          this.backupUsage = usage;
          return;
        }
        this.recordUsageSample(usage);
        this.usage = usage;
        // Refresh the plan ring when the window resets, even if nothing else changes then.
        if (this.usageTimer) clearTimeout(this.usageTimer);
        this.usageTimer = usage.resetsAt && usage.resetsAt > Date.now()
          ? setTimeout(() => this.emit(), Math.min(usage.resetsAt - Date.now() + 1000, MAX_TIMER_MS))
          : undefined;
        this.emit();
      },
    };
    let handle: RunHandleType;
    const checkoutBusy = Array.from(this.running.keys()).some((runningId) => this.quests.get(runningId)?.cwd === cwd);
    if (engine.adapter === EngineAdapter.CLAUDE) {
      const plan = planClaudeRun({
        creature,
        profile: this.profile,
        systemPrompt,
        questId: quest.id,
        resumeSessionId: claudeSession,
        skipWorktree: !!thread?.worktree || !checkoutBusy,
        supports: claudeFlagSupport(engine.bin, this.env()),
        sessionName: `${creature.name} · ${thread?.title ?? MAIN_CHAT_TITLE}`,
        context,
        floorTokens: this.quests.sessionFloor(creature.id),
        unattended: !!options.request?.unattended,
        bridge: {
          serverScript: join(resourcesDir(), 'mcp', 'permission-server.cjs'),
          nodeBinary: process.execPath,
          port: this.approvals.port,
          token: this.approvals.token,
          questId: quest.id,
        },
      });
      if (!claudeSession && !isCompact) this.quests.markFreshSession(quest.id);
      handle = runClaude({ bin: engine.bin, args: [...engine.args, ...plan.args], prompt, cwd, env: this.env(context.artifacts, isLightModel(creature.model) ? '' : this.profile.session.lightModel, backup), timeoutMs: plan.timeoutMs, callbacks });
    } else if (engine.adapter === EngineAdapter.ANTIGRAVITY) {
      const timeoutMs = creature.autonomy === Autonomy.FULL_AUTO ? this.profile.guard.fullAutoMaxMinutes * 60_000 : undefined;
      const args = planAntigravityArgs({ autonomy: creature.autonomy, model: creature.model, addDirs: [creature.dir, ...creature.addDirs], conversationId: agySession });
      // A resumed conversation already holds the creature's instructions; don't pay for them again.
      const fullPrompt = agySession ? prompt : `${systemPrompt}\n\n---\n\n${prompt}`;
      handle = runAntigravity({ bin: engine.bin, args: [...engine.args, ...args], prompt: fullPrompt, cwd, env: this.env(), timeoutMs, callbacks });
    } else {
      const timeoutMs = creature.autonomy === Autonomy.FULL_AUTO ? this.profile.guard.fullAutoMaxMinutes * 60_000 : undefined;
      handle = runCli({ bin: engine.bin, args: engine.args, prompt, systemPrompt, cwd, env: this.env(), timeoutMs, callbacks });
    }
    this.running.set(quest.id, handle);
    if (kind === QuestKind.CHAT) this.liveChats.set(sessionKey, quest.id);
    void handle.done.then((outcome) => {
      this.running.delete(quest.id);
      this.setLive(quest.id, undefined);
      if (this.liveChats.get(sessionKey) === quest.id) {
        this.liveChats.delete(sessionKey);
        // Send what was queued behind this run, in order. Stopping a run keeps the queue, like Esc in the terminal.
        // A command needs a turn of its own, so only plain messages are merged; the rest wait for the next turn.
        const queued = this.chatQueue.get(sessionKey) ?? [];
        this.chatQueue.delete(sessionKey);
        if (queued.length > 0) {
          const isCommand = (entry: ChatRequestType): boolean => entry.text.trim().startsWith('/');
          const batch = isCommand(queued[0]) ? [queued[0]] : queued.slice(0, queued.findIndex(isCommand) === -1 ? queued.length : queued.findIndex(isCommand));
          const rest = queued.slice(batch.length);
          setTimeout(() => {
            try {
              this.chat({
                ...batch[0],
                text: batch.map((entry) => entry.text).join('\n\n'),
                attachments: batch.flatMap((entry) => entry.attachments ?? []),
              });
            } catch {
              // The creature or thread is gone; nothing to send to.
              return;
            }
            if (rest.length > 0) {
              this.chatQueue.set(sessionKey, [...rest, ...(this.chatQueue.get(sessionKey) ?? [])]);
              this.emit();
            }
          }, 0);
        }
      }
      this.approvals.denyAllForQuest(quest.id);
      if (outcome.usage) this.quests.setUsage(quest.id, outcome.usage);
      const finished = this.quests.get(quest.id);
      this.ledger.record(creature.id, {
        usage: outcome.usage ?? finished?.usage,
        handoff: kind === QuestKind.HANDOFF,
        freshSession: !!finished?.freshSession,
        coldReset: cold,
      });
      if (outcome.compactLoop) {
        this.quests.addEvent(quest.id, { kind: EventKind.ERROR, text: outcome.error ?? 'Stopped: the chat kept auto-compacting.' });
        this.quests.setStatus(quest.id, QuestStatus.FAILED);
        return;
      }
      if (outcome.ok) {
        if (outcome.resultText && engine.adapter === EngineAdapter.CLAUDE) this.quests.addEvent(quest.id, { kind: EventKind.RESULT, text: outcome.resultText });
        this.quests.setStatus(quest.id, QuestStatus.DONE);
        if (kind === QuestKind.CHAT) this.proposeNotes(creature, quest.id);
        return;
      }
      if (outcome.cancelled) {
        this.quests.setStatus(quest.id, QuestStatus.CANCELLED);
        return;
      }
      if (outcome.usageLimited) {
        // The rate-limit report is about the Claude plan; other engines only say it in their error.
        const isClaude = engine.adapter === EngineAdapter.CLAUDE;
        const accountReset = isClaude ? limitResetAt(backup ? this.backupUsage : this.usage, outcome.error) ?? Date.now() + UNKNOWN_RESET_MS : 0;
        if (isClaude && backup) this.backupLimitedUntil = accountReset;
        if (isClaude && !backup) this.mainLimitedUntil = accountReset;
        if (isClaude && options.request && this.onBackupAccount()) {
          const request = options.request;
          this.quests.addEvent(quest.id, { kind: EventKind.SYSTEM, text: `Plan usage limit reached. Sending this again on your backup Claude account; the main one resets at ${clockLabel(accountReset)}.` });
          this.quests.setStatus(quest.id, QuestStatus.PAUSED);
          setTimeout(() => {
            try {
              this.chat(request);
            } catch {
              // The creature or thread is gone; nothing to send to.
            }
          }, 0);
          return;
        }
        // On the backup account the message can go again once either account resets.
        const bothReset = backup && this.mainLimitedUntil > Date.now() ? Math.min(this.mainLimitedUntil, accountReset) : undefined;
        const resumeAt = options.request ? bothReset ?? limitResetAt(isClaude ? this.usage : undefined, outcome.error) : undefined;
        if (options.request && resumeAt) {
          this.hold(sessionKey, options.request, resumeAt, quest.id);
          // Not an error the user has to act on, so it reads as a notice.
          this.quests.addEvent(quest.id, { kind: EventKind.SYSTEM, text: `Plan usage limit reached. This message sends again automatically at ${clockLabel(resumeAt)}.` });
        } else {
          this.quests.addEvent(quest.id, { kind: EventKind.ERROR, text: 'Paused: your plan usage limit was reached. Retry after it resets.' });
        }
        this.quests.setStatus(quest.id, QuestStatus.PAUSED);
        return;
      }
      const message = outcome.timedOut
        ? `Stopped after ${this.profile.guard.fullAutoMaxMinutes} minutes (full-auto time limit).`
        : outcome.error ?? 'The engine stopped with an unknown error.';
      // Only a session the CLI can't find is dropped; other errors that merely mention a session keep the chat's context.
      if (/No conversation found/i.test(message) && options.resume) this.quests.clearSession(sessionKey);
      if (AUTH_ERROR_PATTERN.test(message)) void this.refreshAuth();
      this.quests.addEvent(quest.id, { kind: EventKind.ERROR, text: message });
      this.quests.setStatus(quest.id, QuestStatus.FAILED);
    });
    return quest.id;
  }

  // Past the idle limit Claude's prompt cache has expired, so resuming re-bills the whole conversation
  // as a cache write. Antigravity never compacts, so a long idle chat there would also be resent in
  // full. For a big session a fresh start with a recap is far cheaper.
  private isColdAndLarge(sessionId: string): boolean {
    const { idleResetMinutes, idleResetMinTokens } = this.profile.session;
    if (idleResetMinutes <= 0) return false;
    const activity = this.quests.sessionActivity(sessionId);
    if (!activity || Date.now() - activity.at < idleResetMinutes * 60_000) return false;
    // Antigravity doesn't report token counts, so its size is the estimate kept per reply.
    const size = sessionId.startsWith(AGY_SESSION_PREFIX)
      ? this.quests.sessionTokenEstimate(sessionId)
      : activity.contextTokens ?? (sessionId.startsWith(BACKUP_SESSION_PREFIX) ? undefined : sessionContextFromLog(sessionId, this.profile.claudeConfigDir));
    if (sessionId.startsWith(AGY_SESSION_PREFIX)) return (size ?? 0) >= Math.min(idleResetMinTokens, AGY_RESET_MIN_TOKENS);
    const limit = this.quests.sessionInterrupted(sessionId) ? Math.max(idleResetMinTokens, INTERRUPTED_RESUME_MAX_TOKENS) : idleResetMinTokens;
    return (size ?? 0) >= limit;
  }

  // `recorded`: the message is already in the chat log (a held message being sent again).
  chat(request: ChatRequestType, recorded = false): string {
    // /btw: a side question answered from a fork of this chat, like the terminal's.
    const aside = request.text.match(/^\s*\/btw\s+([\s\S]+)$/i);
    if (aside) {
      const started = this.aside(request, aside[1].trim());
      if (started) return started;
      request = { ...request, text: aside[1].trim() };
    }
    const creature = this.creature(request.creatureId);
    const thread = this.threads.get(request.threadId);
    const sessionKey = threadKey(creature.id, thread?.id);
    const waiting = this.held.get(sessionKey);
    if (waiting) {
      // Sending now would only fail again; add it to what goes out after the reset.
      waiting.requests.push(request);
      this.quests.addEvent(waiting.questId, { kind: EventKind.USER, text: request.text });
      this.quests.addEvent(waiting.questId, { kind: EventKind.SYSTEM, text: `Held until the limit resets at ${clockLabel(waiting.resumeAt)}.` });
      this.scheduleHeld();
      return waiting.questId;
    }
    const liveId = this.liveChats.get(sessionKey);
    if (liveId) {
      const paths = Array.from(new Set([...(request.attachments ?? []), ...detectPaths(request.text)]));
      // Screenshots and images go inside the message itself, like pasting one into Claude Code.
      const images = inlineImages(paths.map(downscaleImage));
      const isCommand = request.text.trim().startsWith('/');
      // Like the terminal: a message sent while Claude works is picked up mid-task by the same run.
      // Other files need new folder access and commands need a turn of their own, so those wait instead.
      if (images && !isCommand && this.running.get(liveId)?.send?.(request.text, images)) {
        this.quests.addEvent(liveId, { kind: EventKind.USER, text: request.text });
        return liveId;
      }
      // Shown as a pending bubble under the running reply (see queuedChats in getState).
      this.chatQueue.set(sessionKey, [...(this.chatQueue.get(sessionKey) ?? []), request]);
      this.emit();
      return liveId;
    }
    const paths = Array.from(new Set([...(request.attachments ?? []), ...detectPaths(request.text)]));
    const prepared = prepareAttachments(paths).map((entry) => ({ ...entry, target: downscaleImage(entry.target) }));
    if (prepared.length === 0) return this.launch(creature, QuestKind.CHAT, request.text, { resume: true, record: !recorded, thread, request });
    const moved = prepared.filter((entry) => entry.source !== entry.target);
    const notes = moved.map((entry) => `- ${entry.source} is available at ${entry.target}${entry.source.endsWith('.zip') ? ' (unzipped)' : ''}`);
    const prompt = notes.length > 0 ? `${request.text}\n\n${notes.join('\n')}` : request.text;
    const withAccess = { ...creature, addDirs: [...creature.addDirs, ...attachmentDirs(prepared.map((entry) => entry.target))] };
    return this.launch(withAccess, QuestKind.CHAT, prompt, { resume: true, record: !recorded, thread, request });
  }

  // Forks the chat's session (full context, own copy) with no tools, so the answer can't touch the work or the history.
  // Returns undefined when there is no Claude session to fork yet; the caller then sends it as a normal message.
  private aside(request: ChatRequestType, question: string): string | undefined {
    const creature = this.creature(request.creatureId);
    const thread = this.threads.get(request.threadId);
    const stored = this.quests.sessionFor(threadKey(creature.id, thread?.id));
    const engine = this.profile.engines[creature.engine] ?? this.profile.engines.claude;
    if (!question || !stored || engine.adapter !== EngineAdapter.CLAUDE || stored.startsWith(AGY_SESSION_PREFIX) || stored.startsWith(BACKUP_SESSION_PREFIX)) return undefined;
    const cwdBase = thread?.cwd ?? creature.cwd;
    const cwd = cwdBase && existsSync(cwdBase) ? cwdBase : this.profile.vault;
    const id = randomUUID();
    const entry: AsideType = { id, creatureId: creature.id, threadId: thread?.id, question };
    this.asides.set(id, entry);
    this.emit();
    const model = this.quests.sessionActivity(stored)?.model;
    const handle = runClaude({
      bin: engine.bin,
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--resume', stored, '--fork-session', ...(model ? ['--model', model] : [])],
      prompt: `Side question from the user, asked while the main work carries on. Answer it briefly from what you already know in this conversation. You have no tools, so don't try to run anything or continue the task.\n\n${question}`,
      cwd,
      env: this.env(),
      callbacks: { onEvent: () => undefined },
    });
    void handle.done.then((outcome) => {
      if (!this.asides.has(id)) return;
      this.asides.set(id, outcome.ok ? { ...entry, answer: outcome.resultText || 'No answer.' } : { ...entry, error: outcome.error ?? 'The side question failed.' });
      this.emit();
    });
    return id;
  }

  dismissAside(id: string): void {
    this.asides.delete(id);
    this.emit();
  }

  private hold(sessionKey: string, request: ChatRequestType, resumeAt: number, questId: string): void {
    const existing = this.held.get(sessionKey);
    this.held.set(sessionKey, {
      creatureId: request.creatureId,
      threadId: request.threadId,
      resumeAt,
      questId,
      requests: [...(existing?.requests ?? []), request],
    });
    this.scheduleHeld();
    this.emit();
  }

  private recordUsageSample(usage: UsageType): void {
    if (usage.fiveHour === undefined) return;
    // A new window starts the climb over.
    if (this.usage?.resetsAt !== usage.resetsAt) this.usageSamples = [];
    this.usageSamples = [...this.usageSamples, { at: usage.updatedAt, fiveHour: usage.fiveHour }].slice(-USAGE_SAMPLES_KEPT);
  }

  // Claude Code only reports usage during a run, so once the 5-hour window has reset the last
  // report is stale: count the window as empty until the next run reports again.
  private currentUsage(): UsageType | undefined {
    const usage = this.usage;
    if (!usage?.resetsAt || usage.resetsAt > Date.now()) return usage && { ...usage, hitsLimitAt: forecastLimitAt(this.usageSamples, usage.resetsAt) };
    return { ...usage, status: 'allowed', fiveHour: 0, resetsAt: undefined };
  }

  // Call after any change to held messages: saves them and times the next send.
  private scheduleHeld(): void {
    this.quests.saveHeld(Object.fromEntries(this.held));
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
    if (this.held.size === 0) return;
    const next = Math.min(...Array.from(this.held.values()).map((entry) => entry.resumeAt));
    this.heldTimer = setTimeout(() => {
      this.heldTimer = undefined;
      const now = Date.now();
      Array.from(this.held.entries())
        .filter(([, entry]) => entry.resumeAt + RESET_GRACE_MS <= now)
        .forEach(([key]) => this.releaseHeld(key));
      this.scheduleHeld();
    }, Math.min(MAX_TIMER_MS, Math.max(0, next + RESET_GRACE_MS - Date.now())));
  }

  // Sends a session's held messages as one, the way queued messages go out.
  private releaseHeld(sessionKey: string): void {
    const entry = this.held.get(sessionKey);
    if (!entry) return;
    this.held.delete(sessionKey);
    this.scheduleHeld();
    // The original run is handled now: its message goes out in the new one.
    this.quests.addEvent(entry.questId, { kind: EventKind.SYSTEM, text: 'Sent again below.' });
    this.quests.setStatus(entry.questId, QuestStatus.DONE);
    this.emit();
    try {
      const questId = this.chat({
        creatureId: entry.creatureId,
        threadId: entry.threadId,
        text: entry.requests.map((request) => request.text).join('\n\n'),
        attachments: entry.requests.flatMap((request) => request.attachments ?? []),
      }, true);
      this.quests.addEvent(questId, { kind: EventKind.SYSTEM, text: 'Sending your held message now.' });
    } catch {
      // The creature or thread is gone; nothing to send to.
    }
  }

  sendHeldNow(creatureId: string, threadId?: string): void {
    this.releaseHeld(threadKey(creatureId, threadId));
    this.scheduleHeld();
  }

  private knownOutputs(): Set<string> {
    this.outputs ??= new Set(this.quests.list().flatMap((quest) => quest.events.filter((event) => event.kind === EventKind.OUTPUT).map((event) => event.text)));
    return this.outputs;
  }

  // Only files listed as some reply's output are served to the chat, never arbitrary paths.
  isOutput(path: string): boolean {
    return this.knownOutputs().has(path);
  }

  listCommands(creatureId: string): CommandInfoType[] {
    const creature = this.creature(creatureId);
    const configDir = this.profile.claudeConfigDir ?? join(homedir(), '.claude');
    const projectDirs = [creature.cwd, this.profile.vault].filter((dir): dir is string => !!dir);
    return [...listTemplates(this.profile.vault), ...describeCommands(this.commandNames.get(creatureId), projectDirs, configDir)];
  }

  cancelQueued(creatureId: string, threadId?: string): void {
    this.chatQueue.delete(threadKey(creatureId, threadId));
    this.emit();
  }

  cancelHeld(creatureId: string, threadId?: string): void {
    const sessionKey = threadKey(creatureId, threadId);
    const entry = this.held.get(sessionKey);
    if (!entry) return;
    this.held.delete(sessionKey);
    this.quests.addEvent(entry.questId, { kind: EventKind.SYSTEM, text: 'Held message cancelled.' });
    this.quests.setStatus(entry.questId, QuestStatus.CANCELLED);
    this.scheduleHeld();
    this.emit();
  }

  private async ask(request: AskRequestType): Promise<string> {
    const parent = this.quests.get(request.questId);
    if (!parent) throw new Error('The asking quest is no longer running.');
    const key = request.creature.trim().toLowerCase();
    const target = this.creatures.find((entry) => entry.id.toLowerCase() === key || entry.name.toLowerCase() === key);
    if (!target) throw new Error(`No creature "${request.creature}". Teammates: ${this.creatures.map((entry) => entry.id).join(', ')}.`);
    if (target.id === parent.creatureId) throw new Error('A creature cannot ask itself.');
    const parentDepth = this.depth.get(parent.id) ?? 0;
    if (parentDepth >= MAX_HANDOFF_DEPTH) throw new Error(`Handoff chain limit (${MAX_HANDOFF_DEPTH}) reached. Answer with what you have.`);
    const asker = this.creatures.find((entry) => entry.id === parent.creatureId);
    const askerLabel = asker ? `${asker.name} (${asker.role})` : parent.creatureId;
    const prompt = `${askerLabel} is asking you this as part of their task. Answer it fully and concisely; they only see your final answer.\n\n${request.question}`;
    const childId = this.launch(target, QuestKind.HANDOFF, prompt, {
      resume: false,
      record: true,
      parentId: parent.id,
      askedBy: parent.creatureId,
      recordText: request.question,
    });
    this.depth.set(childId, parentDepth + 1);
    const handle = this.running.get(childId);
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, HANDOFF_TIMEOUT_MS));
    if (handle) await Promise.race([handle.done.then(() => undefined), timeout]);
    const child = this.quests.get(childId);
    if (child && (child.status === QuestStatus.RUNNING || child.status === QuestStatus.WAITING)) {
      handle?.cancel();
      return `${target.name} did not answer within ${HANDOFF_TIMEOUT_MS / 60_000} minutes.`;
    }
    const answer = [...(child?.events ?? [])].reverse().find((event) => event.kind === EventKind.RESULT || event.kind === EventKind.TEXT);
    const failure = [...(child?.events ?? [])].reverse().find((event) => event.kind === EventKind.ERROR);
    if (child?.status !== QuestStatus.DONE) return `${target.name} could not answer: ${failure?.text ?? child?.status ?? 'unknown error'}`;
    return answer?.text ?? `${target.name} finished without an answer.`;
  }

  installSkill(request: SkillInstallRequestType): string {
    if (!request.creatureId) {
      const skillsDir = join(this.profile.claudeConfigDir ?? join(homedir(), '.claude'), 'skills');
      return installSkill(request.path, skillsDir);
    }
    const creature = this.creature(request.creatureId);
    const name = installSkill(request.path, join(creature.dir, 'skills'));
    if (!creature.skills.includes(name)) updateCreatureFile(creature, { skills: [...creature.skills, name] });
    this.reloadVault();
    return name;
  }

  hatch(request: HatchRequestType): string {
    const creature = hatcheryCreature(this.profile, request.repos);
    const nextNo = this.creatures.reduce((max, entry) => Math.max(max, entry.no), 0) + 1;
    return this.launch(creature, QuestKind.HATCH, buildHatchPrompt(request, this.profile, nextNo), { resume: false, record: false });
  }

  private proposeNotes(creature: CreatureType, questId: string): void {
    const mode = this.profile.daycareMode;
    if (mode === DaycareMode.OFF) return;
    const quest = this.quests.get(questId);
    if (!quest || quest.events.length < 2) return;
    const save = (items: ProposalType[]): void => {
      const ids = writeProposals(this.profile.vault, creature, quest, items);
      if (ids.length === 0) return;
      const autoApprove = this.profile.daycareAutoApproveFullAuto && creature.autonomy === Autonomy.FULL_AUTO && !creature.learnsReview;
      if (autoApprove) ids.forEach((id) => this.decideDaycare({ id, action: DaycareAction.APPROVE }));
      this.emit();
    };
    if (mode === DaycareMode.FREE) {
      save(inlineProposals(this.profile.vault, creature, quest));
      return;
    }
    if (!worthReviewing(quest)) return;
    const engine = this.profile.engines.claude;
    const handle = runClaude({
      bin: engine.bin,
      // Runs after every chat that did real work, so keep it on the cheapest model.
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--model', DAYCARE_MODEL],
      prompt: buildProposalPrompt(creature, quest),
      cwd: this.profile.vault,
      env: this.env(),
      callbacks: { onEvent: () => undefined },
    });
    void handle.done.then((outcome) => {
      if (outcome.ok) save(parseProposals(outcome.resultText));
    });
  }

  cancel(questId: string): void {
    this.running.get(questId)?.cancel();
  }

  decideApproval(decision: ApprovalDecisionType): void {
    this.approvals.decide(decision.id, decision.decision, decision.answers);
  }

  createThread(request: ThreadCreateRequestType): string {
    this.creature(request.creatureId);
    const repoPath = request.repo ? this.profile.repos[request.repo] : undefined;
    if (request.repo && !repoPath) throw new Error(`Unknown repo "${request.repo}". Add it under repos: in profile.yaml.`);
    const thread = this.threads.create(request, repoPath);
    this.emit();
    return thread.id;
  }

  archiveThread(id: string, removeWorktree: boolean): void {
    const thread = this.threads.get(id);
    this.threads.archive(id, removeWorktree, thread?.repo ? this.profile.repos[thread.repo] : undefined);
    this.emit();
  }

  restoreThread(id: string): void {
    this.threads.restore(id);
    this.emit();
  }

  deleteThread(id: string): void {
    const thread = this.threads.get(id);
    if (!thread) return;
    this.threads.remove(id, thread.repo ? this.profile.repos[thread.repo] : undefined);
    this.dropPending(threadKey(thread.creatureId, id));
    this.quests.clearThread(thread.creatureId, id).forEach((questId) => {
      this.running.get(questId)?.cancel();
      this.running.delete(questId);
      this.approvals.denyAllForQuest(questId);
    });
    this.emit();
  }

  private dropPending(sessionKey: string): void {
    this.chatQueue.delete(sessionKey);
    this.held.delete(sessionKey);
    this.liveChats.delete(sessionKey);
    this.scheduleHeld();
  }

  // Claude Code's own /compact: summarizes the chat in place so it keeps its context but costs less per step.
  compactThread(creatureId: string, threadId?: string): string {
    const creature = this.creature(creatureId);
    const thread = this.threads.get(threadId);
    const sessionKey = threadKey(creature.id, thread?.id);
    if (this.liveChats.has(sessionKey)) throw new Error(`${creature.name} is still working. Compact when the reply is done.`);
    if (!this.quests.sessionFor(sessionKey)) throw new Error('Nothing to compact yet.');
    return this.launch(creature, QuestKind.CHAT, '/compact', { resume: true, record: true, thread });
  }

  // Hand the chat to the real Claude Code terminal UI: same session, same folder, same notes access.
  openThreadInTerminal(creatureId: string, threadId?: string): void {
    const creature = this.creature(creatureId);
    const thread = this.threads.get(threadId);
    const sessionKey = threadKey(creature.id, thread?.id);
    if (this.liveChats.has(sessionKey)) throw new Error(`${creature.name} is still working. Open it in the terminal when the reply is done.`);
    const stored = this.quests.sessionFor(sessionKey);
    if (!stored || stored.startsWith(AGY_SESSION_PREFIX)) throw new Error('This chat has no Claude Code session to open yet.');
    const onBackup = stored.startsWith(BACKUP_SESSION_PREFIX);
    const folder = thread?.cwd ?? creature.cwd;
    const cwd = folder && existsSync(folder) ? folder : this.profile.vault;
    openSessionTerminal({
      bin: (this.profile.engines[creature.engine] ?? this.profile.engines.claude).bin,
      cwd,
      sessionId: stored.replace(BACKUP_SESSION_PREFIX, ''),
      addDirs: [creature.dir, ...creature.addDirs].filter((dir) => existsSync(dir)),
      claudeConfigDir: onBackup ? claudeDirEnv(this.profile.limitFallbackConfigDir) : this.profile.claudeConfigDir,
    });
  }

  clearThread(creatureId: string, threadId?: string): void {
    this.dropPending(threadKey(creatureId, threadId));
    const source = this.threads.get(threadId);
    const first = [...this.quests.list()]
      .reverse()
      .find((quest) => quest.creatureId === creatureId && (quest.kind === QuestKind.CHAT || quest.kind === QuestKind.HANDOFF) && quest.threadId === threadId);
    if (first) {
      const stash = this.threads.add({
        creatureId,
        title: threadTitle(first.title, source?.title ?? MAIN_CHAT_TITLE),
        kind: ThreadKind.CLEARED,
        archived: true,
        repo: source?.repo,
        cwd: source?.cwd,
        branch: source?.branch,
        pr: source?.pr,
      });
      this.quests.moveChat(creatureId, threadId, stash.id).forEach((questId) => {
        this.running.get(questId)?.cancel();
        this.approvals.denyAllForQuest(questId);
      });
    }
    this.emit();
  }

  reorderCreatures(ids: string[]): void {
    const ordered = [
      ...ids.map((id) => this.creatures.find((entry) => entry.id === id)).filter((entry): entry is CreatureType => !!entry),
      ...this.creatures.filter((entry) => !ids.includes(entry.id)),
    ];
    ordered.forEach((creature, index) => {
      if (creature.no !== index + 1) updateCreatureFile(creature, { no: index + 1 });
    });
    this.reloadVault();
  }

  setAutonomy(creatureId: string, autonomy: AutonomyType): void {
    updateCreatureFile(this.creature(creatureId), { autonomy });
    this.reloadVault();
  }

  // Models a creature can pick for its engine. Claude's short list lives in the renderer;
  // engines that can list their own models (Antigravity) are asked. null = no picker.
  async engineModels(engineName: string): Promise<{ id: string; label: string }[] | null> {
    const engine = this.profile.engines[engineName];
    if (!engine || engine.adapter !== EngineAdapter.ANTIGRAVITY) return null;
    return listAntigravityModels(engine.bin, this.env());
  }

  setModel(creatureId: string, model: string): void {
    updateCreatureFile(this.creature(creatureId), { model: model.trim() || undefined });
    this.reloadVault();
  }

  setEffort(creatureId: string, effort: string): void {
    updateCreatureFile(this.creature(creatureId), { effort: effort.trim() || undefined });
    this.reloadVault();
  }

  setEngine(creatureId: string, engine: string): void {
    if (!this.profile.engines[engine]) throw new Error(`Unknown engine "${engine}". Add it under engines: in profile.yaml.`);
    const creature = this.creature(creatureId);
    // A Claude model name means nothing to another engine, so drop it when switching.
    updateCreatureFile(creature, engine === creature.engine ? { engine } : { engine, model: undefined });
    this.reloadVault();
  }

  setSprite(creatureId: string, sourcePath: string): void {
    setOverride(this.profile.spriteOverrides, creatureId, sourcePath);
    this.spriteRev[creatureId] = (this.spriteRev[creatureId] ?? 0) + 1;
    this.emit();
  }

  resetSprite(creatureId: string): void {
    clearOverride(this.profile.spriteOverrides, creatureId);
    this.spriteRev[creatureId] = (this.spriteRev[creatureId] ?? 0) + 1;
    this.emit();
  }

  decideDaycare(decision: DaycareDecisionType): void {
    if (decision.action === DaycareAction.APPROVE) {
      if (approveNote(this.profile.vault, decision.id)) this.quests.countLearned(1);
    } else {
      dismissNote(this.profile.vault, decision.id);
    }
    this.emit();
  }

  setCreatureContext(request: CreatureContextRequestType): void {
    if (!CONTEXT_OPTION_IDS.includes(request.option)) throw new Error('Unknown context option.');
    updateCreatureFile(this.creature(request.creatureId), { [request.option]: request.enabled });
    this.reloadVault();
  }

  setCreatureGithub(creatureId: string, enabled: boolean): void {
    updateCreatureFile(this.creature(creatureId), { github: enabled ? true : undefined });
    this.reloadVault();
  }

  setCreatureBudget(creatureId: string, weeklyUsd: number): void {
    const amount = Number(weeklyUsd);
    updateCreatureFile(this.creature(creatureId), { budget: Number.isFinite(amount) && amount > 0 ? { weeklyUsd: amount } : undefined });
    this.reloadVault();
  }

  brainHealth(creatureId: string): BrainHealthType {
    const creature = this.creature(creatureId);
    return this.noteReads.health(brainFiles(creature), inlinedNotePaths(creature, this.profile), this.profile.vault);
  }

  onNudge(listener: (nudge: NudgeType) => void): () => void {
    this.nudgeListeners.add(listener);
    return () => this.nudgeListeners.delete(listener);
  }

  private nudge(nudge: NudgeType): void {
    this.nudgeListeners.forEach((listener) => listener(nudge));
  }

  private refreshTerminalSessions(): void {
    const watch = this.profile.watch;
    const next = watch.terminalSessions
      ? scanTerminalSessions(this.profile.claudeConfigDir, { largeTokens: watch.largeTokens, coldMinutes: this.profile.session.idleResetMinutes || DEFAULT_COLD_MINUTES })
      : [];
    next.forEach((session) => {
      const seen = this.seenSessions.get(session.sessionId);
      const size = `${Math.round(session.contextTokens / TOKENS_PER_K)}k tokens`;
      if (watch.notify && seen && session.large && !seen.large) {
        this.nudge({ title: `${session.project} session is at ${size}`, body: 'Every step resends all of it. Run /compact there, or adopt it into a creature thread from the Trainer tab.' });
      } else if (watch.notify && seen && session.large && session.cold && !seen.cold) {
        this.nudge({ title: `${session.project} session went cold at ${size}`, body: 'Its cache expired, so resuming re-bills the whole conversation. Start fresh, or adopt it into a creature thread from the Trainer tab.' });
      }
      this.seenSessions.set(session.sessionId, { large: session.large, cold: session.cold });
    });
    const changed = JSON.stringify(next) !== JSON.stringify(this.terminalSessions);
    this.terminalSessions = next;
    if (changed) this.emit();
  }

  adoptSession(request: SessionAdoptRequestType): string {
    const session = this.terminalSessions.find((entry) => entry.sessionId === request.sessionId);
    if (!session) throw new Error('That terminal session is no longer listed.');
    this.creature(request.creatureId);
    const recap = terminalSessionRecap(this.profile.claudeConfigDir, session.sessionId);
    const cwd = session.cwd && existsSync(session.cwd) ? session.cwd : undefined;
    const thread = this.threads.adopt(request.creatureId, session.title, cwd, recap, session.sessionId);
    this.emit();
    return thread.id;
  }

  saveSchedule(request: ScheduleSaveRequestType): string {
    this.creature(request.creatureId);
    const id = this.schedules.save(request);
    this.emit();
    return id;
  }

  deleteSchedule(id: string): void {
    this.schedules.remove(id);
    this.emit();
  }

  runSchedule(id: string): void {
    const schedule = this.schedules.get(id);
    if (!schedule) throw new Error('That recurring quest no longer exists.');
    this.schedules.markRan(id);
    this.fireSchedule(schedule);
  }

  private scheduleFromCreature(request: ScheduleToolRequestType): string {
    const quest = this.quests.get(request.questId);
    if (!quest) throw new Error('The asking quest is no longer running.');
    const cadences = Object.values(ScheduleCadence) as string[];
    if (!request.cadence || !cadences.includes(request.cadence)) throw new Error(`cadence must be one of ${cadences.join(', ')}.`);
    const time = String(request.time ?? '').match(SCHEDULE_TIME);
    if (!time) throw new Error('time must be HH:MM in 24-hour local time, for example 00:00.');
    if (!String(request.prompt ?? '').trim()) throw new Error('prompt is required: write what should run each time.');
    const home = this.threads.get(quest.threadId);
    const ownThread = home && !home.archived
      ? undefined
      : this.threads.add({
          creatureId: quest.creatureId,
          title: threadTitle(String(request.prompt ?? ''), RECURRING_THREAD_TITLE),
          kind: ThreadKind.RECURRING,
          recap: quest.sessionId ? this.quests.recap(quest.sessionId) || undefined : undefined,
        });
    const id = this.schedules.save({
      creatureId: quest.creatureId,
      threadId: ownThread?.id ?? home?.id,
      prompt: String(request.prompt ?? ''),
      cadence: request.cadence as ScheduleCadenceType,
      hour: Number(time[1]),
      minute: Number(time[2]),
      weekday: Number(request.weekday ?? 0),
      enabled: true,
    });
    const next = this.schedules.get(id)?.nextRunAt ?? Date.now();
    this.quests.addEvent(quest.id, { kind: EventKind.SYSTEM, text: `Recurring quest created (${request.cadence}, ${time[0]}). Pause or delete it in the Quests tab.` });
    this.emit();
    return `Scheduled. First run: ${new Date(next).toLocaleString()}. It runs ${ownThread ? `in its own thread, "${ownThread.title}", not in this chat,` : 'in this thread'} while Trainer HQ is open; the user can pause or delete it in the Quests tab.`;
  }

  reviewFiles(questId: string): ReviewFileType[] {
    const quest = this.quests.get(questId);
    if (!quest) throw new Error('That quest is no longer in the log.');
    return reviewFiles(quest.changedFiles ?? []);
  }

  // Approve just files the quest away. Discard puts its files back to the last commit and returns
  // the ones that could not be restored.
  async decideReview(decision: ReviewDecisionType, trash: (path: string) => Promise<void>): Promise<string[]> {
    const quest = this.quests.get(decision.questId);
    if (!quest) throw new Error('That quest is no longer in the log.');
    if (decision.verdict === ReviewVerdict.APPROVED) {
      this.quests.setReview(quest.id, ReviewVerdict.APPROVED);
      return [];
    }
    const failed = await discardFiles(quest.changedFiles ?? [], trash);
    this.quests.setReview(quest.id, ReviewVerdict.DISCARDED);
    this.quests.addEvent(quest.id, {
      kind: EventKind.SYSTEM,
      text: failed.length === 0
        ? 'Changes discarded from the review inbox: its files were put back to the last commit, and new files moved to the Trash.'
        : `Changes discarded from the review inbox, except ${failed.join(', ')}, which could not be restored.`,
    });
    return failed;
  }

  private runDueSchedules(): void {
    this.schedules.due().forEach((schedule) => {
      this.schedules.markRan(schedule.id);
      this.fireSchedule(schedule);
    });
  }

  private scheduleThread(schedule: ScheduleType): ThreadType {
    const existing = this.threads.get(schedule.threadId);
    if (existing && !existing.archived) return existing;
    if (existing?.kind === ThreadKind.RECURRING) {
      this.threads.restore(existing.id);
      return existing;
    }
    const thread = this.threads.add({
      creatureId: schedule.creatureId,
      title: threadTitle(schedule.prompt, RECURRING_THREAD_TITLE),
      kind: ThreadKind.RECURRING,
    });
    this.schedules.setThread(schedule.id, thread.id);
    return thread;
  }

  private fireSchedule(schedule: ScheduleType): void {
    const skip = (reason: string): void => {
      this.errors = [...this.errors, `Recurring quest skipped: ${reason}`];
      this.nudge({ title: 'Recurring quest skipped', body: reason });
    };
    try {
      const creature = this.creature(schedule.creatureId);
      const thread = this.scheduleThread(schedule);
      const sessionKey = threadKey(creature.id, thread.id);
      // An overrunning or held run would otherwise get this one queued behind it, and an hourly
      // quest that takes longer than an hour would pile up runs.
      if (this.liveChats.has(sessionKey) || this.held.has(sessionKey)) {
        this.nudge({ title: `${creature.name}: recurring quest still running`, body: 'Its previous run has not finished, so this one was skipped.' });
        this.emit();
        return;
      }
      const budget = creature.weeklyBudgetUsd;
      if (budget && this.ledger.spentSince(creature.id, BUDGET_DAYS) >= budget) {
        skip(`${creature.name} has reached its weekly budget of $${budget.toFixed(2)}.`);
        this.emit();
        return;
      }
      // Each run starts fresh with a short recap of the last one, instead of resending every earlier run.
      const stored = this.quests.sessionFor(sessionKey);
      if (stored) {
        this.threads.setRecap(thread.id, this.quests.recap(stored, 1));
        this.quests.clearSession(sessionKey);
      }
      const questId = this.chat({ creatureId: creature.id, text: schedule.prompt, threadId: thread.id, unattended: true });
      this.quests.addEvent(questId, { kind: EventKind.SYSTEM, text: 'Recurring quest: started on its schedule, in a fresh session.' });
    } catch (error) {
      skip((error as Error).message);
    }
    this.emit();
  }

  switchProfile(profileId: string): void {
    if (profileId === this.profileId) return;
    setActiveProfile(profileId);
    this.loadProfile();
  }

  setOverlayDisplay(surface: 'notch' | 'dock', displayId: number): void {
    this.ui = surface === 'notch' ? { ...this.ui, notchDisplay: displayId } : { ...this.ui, dockDisplay: displayId };
    saveUi(this.ui);
    this.emit();
  }

  setDockHidden(hidden: boolean): void {
    this.ui = { ...this.ui, dockHidden: hidden };
    saveUi(this.ui);
    this.emit();
  }

  setDockSize(size: DockSizeType): void {
    this.ui = { ...this.ui, dockSize: size };
    saveUi(this.ui);
    this.emit();
  }

  dockSize(): DockSizeType {
    return this.ui.dockSize;
  }

  getSettings(): ProfileSettingsType {
    return readSettings(this.profile.vault);
  }

  saveSettings(settings: ProfileSettingsType): void {
    writeSettings(this.profile.vault, settings);
    this.profile = loadProfileConfig(this.profile.vault);
    this.profiles = this.profiles.map((entry) => (entry.id === this.profileId ? { ...entry, name: this.profile.name } : entry));
    this.reloadVault();
    void this.refreshAuth();
  }

  prerequisites(): Promise<PrerequisiteType[]> {
    resetFlagSupport();
    return checkPrerequisites(this.profile.engines.claude.bin, this.env());
  }

  setOnboarded(done: boolean): void {
    this.ui = { ...this.ui, onboarded: done };
    saveUi(this.ui);
    this.emit();
  }

  pointCreaturesAt(repoPath: string): number {
    const stale = this.creatures.filter((creature) => !creature.cwd || !existsSync(creature.cwd));
    stale.forEach((creature) => updateCreatureFile(creature, { cwd: repoPath }));
    this.reloadVault();
    return stale.length;
  }

  isDockHidden(): boolean {
    return this.ui.dockHidden;
  }

  createProfile(request: ProfileCreateRequestType): string {
    const name = request.name.trim();
    if (!name) throw new Error('Give the profile a name.');
    if (!request.vault.trim()) throw new Error('Pick a folder for the vault.');
    const id = addProfile(name, request.vault.trim(), request.claudeConfigDir?.trim() || undefined);
    this.loadProfile();
    return id;
  }

  async refreshAuth(): Promise<void> {
    const engine = this.profile.engines.claude;
    this.auth = await checkAuth(engine.bin, this.env());
    this.emit();
  }

  openLogin(): void {
    openLoginTerminal(this.profile.engines.claude.bin, this.profile.claudeConfigDir);
  }

  // Which editor code links open in (profile.yaml `editor:`); undefined picks the first one installed.
  editor(): string | undefined {
    return this.profile.editor;
  }

  vaultPath(): string {
    return this.profile.vault;
  }

  // Look for a newer build on GitHub once shortly after launch, then every few hours.
  startUpdateChecks(): void {
    if (this.updateTimer) return;
    setTimeout(() => void this.checkUpdate(), UPDATE_FIRST_CHECK_MS);
    this.updateTimer = setInterval(() => void this.checkUpdate(), UPDATE_CHECK_MS);
  }

  async checkUpdate(): Promise<UpdateInfoType | undefined> {
    this.update = await checkForUpdate();
    this.emit();
    return this.update;
  }

  // Pull the new commits and reinstall, in Terminal so the user sees every step.
  installUpdate(): void {
    const dir = this.update?.sourceDir;
    if (!dir || !existsSync(join(dir, '.git'))) throw new Error('The source folder this app was built from is gone. Pull and run npm run install:app in your checkout.');
    runInTerminal(`cd ${JSON.stringify(dir)} && git pull --ff-only && npm install && npm run install:app`);
  }

  signIn(kind: unknown): void {
    if (!isSignInKind(kind)) throw new Error('Unknown sign-in.');
    runInTerminal(SIGN_IN_COMMAND[kind]);
  }

  stop(): void {
    this.running.forEach((handle) => handle.cancel());
    this.stopWatching?.();
    if (this.authTimer) clearInterval(this.authTimer);
    if (this.updateTimer) clearInterval(this.updateTimer);
    if (this.heldTimer) clearTimeout(this.heldTimer);
    if (this.usageTimer) clearTimeout(this.usageTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.lab.stopAll();
    this.approvals.stop();
    this.ledger.flush();
  }
}
