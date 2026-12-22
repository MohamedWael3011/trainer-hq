import { randomBytes, randomUUID } from 'crypto';
import { createServer, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';
import { Decision, type DecisionType } from '@shared/constants';
import type { ApprovalType, QuestionType } from '@shared/types';

type OutcomeType = { decision: DecisionType; answers?: Record<string, string> };

type PendingType = {
  approval: ApprovalType;
  input: unknown;
  resolve: (outcome: OutcomeType) => void;
};

type ApprovalRequestType = {
  questId: string;
  tool_name: string;
  input: unknown;
};

const HOST = '127.0.0.1';
const SUMMARY_LIMIT = 240;
const AUTH_HEADER = 'x-thq-token';
const ROUTE = '/approve';
const ASK_ROUTE = '/ask';
const SCHEDULE_ROUTE = '/schedule';
export const QUESTION_TOOL = 'AskUserQuestion';

// The questions in an AskUserQuestion call, or undefined when the input is not one.
export const readQuestions = (toolName: string, input: unknown): QuestionType[] | undefined => {
  if (toolName !== QUESTION_TOOL) return undefined;
  const list = (input as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(list)) return undefined;
  const questions = list
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && typeof (item as { question?: unknown }).question === 'string')
    .map((item) => ({
      question: String(item.question),
      header: typeof item.header === 'string' ? item.header : undefined,
      multiSelect: item.multiSelect === true,
      options: (Array.isArray(item.options) ? item.options : [])
        .filter((option): option is Record<string, unknown> => !!option && typeof option === 'object' && typeof (option as { label?: unknown }).label === 'string')
        .map((option) => ({ label: String(option.label), description: typeof option.description === 'string' ? option.description : undefined })),
    }));
  return questions.length > 0 ? questions : undefined;
};

// Headless Claude reads the user's picks from `answers` in the allowed input, keyed by question text.
export const permissionPayload = (input: unknown, outcome: OutcomeType, questions: boolean): Record<string, unknown> => {
  if (outcome.decision === Decision.DENY) {
    return { behavior: 'deny', message: questions ? 'The user chose not to answer these questions in Trainer HQ.' : 'The user denied this action in Trainer HQ.' };
  }
  if (!questions) return { behavior: 'allow', updatedInput: input };
  return { behavior: 'allow', updatedInput: { ...(input as Record<string, unknown>), answers: outcome.answers ?? {} } };
};

export type AskRequestType = {
  questId: string;
  creature: string;
  question: string;
};

export type ScheduleToolRequestType = {
  questId: string;
  prompt?: string;
  cadence?: string;
  time?: string;
  weekday?: number;
};

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });

export const summarizeToolInput = (toolName: string, input: unknown): string => {
  const data = (input ?? {}) as Record<string, unknown>;
  if (toolName.endsWith('ask_creature') && typeof data.creature === 'string') {
    return `ask ${data.creature}: ${String(data.question ?? '')}`.slice(0, SUMMARY_LIMIT);
  }
  if ((toolName === 'Agent' || toolName === 'Task') && typeof data.description === 'string') {
    return `Helper agent: ${data.description}`.slice(0, SUMMARY_LIMIT);
  }
  if (toolName === 'Bash' && data.run_in_background === true && typeof data.command === 'string') {
    return `Bash (background) ${data.command}`.slice(0, SUMMARY_LIMIT);
  }
  if (toolName === 'BashOutput' || toolName === 'TaskOutput') return 'Checked on the background task';
  if (toolName === 'TodoWrite' && Array.isArray(data.todos)) return `Updated the plan (${data.todos.length} steps)`;
  const pick = data.command ?? data.file_path ?? data.path ?? data.pattern ?? data.url ?? data.query ?? data.skill;
  const text = typeof pick === 'string' ? pick : JSON.stringify(data);
  return `${toolName} ${text}`.slice(0, SUMMARY_LIMIT);
};

const DETAIL_LIMIT = 2_000;
const DIFF_LINES = 60;

export type ToolDetailType = { detail?: string; diff?: boolean; file?: string };

const clip = (text: string): string => (text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}\n…` : text);

const diffLines = (prefix: string, text: string): string[] => {
  const lines = text.split('\n');
  const shown = lines.slice(0, DIFF_LINES).map((line) => `${prefix}${line}`);
  return lines.length > DIFF_LINES ? [...shown, `${prefix}… ${lines.length - DIFF_LINES} more lines`] : shown;
};

const editDiff = (edits: { old_string?: unknown; new_string?: unknown }[]): string =>
  edits
    .map((edit) => [...diffLines('- ', String(edit.old_string ?? '')), ...diffLines('+ ', String(edit.new_string ?? ''))].join('\n'))
    .join('\n@@\n');

// The whole tool call, for the expandable row in a chat: the full command, or an edit as a diff.
export const toolDetail = (toolName: string, input: unknown): ToolDetailType => {
  const data = (input ?? {}) as Record<string, unknown>;
  const file = typeof data.file_path === 'string' ? data.file_path : typeof data.notebook_path === 'string' ? data.notebook_path : undefined;
  if (toolName === 'Edit') return { detail: clip(editDiff([data])), diff: true, file };
  if (toolName === 'MultiEdit' && Array.isArray(data.edits)) return { detail: clip(editDiff(data.edits as Record<string, unknown>[])), diff: true, file };
  if (toolName === 'Write' && typeof data.content === 'string') return { detail: clip(diffLines('+ ', data.content).join('\n')), diff: true, file };
  if (toolName === 'Bash' && typeof data.command === 'string') {
    const why = typeof data.description === 'string' && data.description.trim() ? `# ${data.description.trim()}\n` : '';
    return { detail: clip(`${why}${data.command}`) };
  }
  if (toolName === 'Read' || toolName === 'TodoWrite' || toolName === 'BashOutput' || toolName === 'TaskOutput') return { file };
  const keys = Object.keys(data);
  if (keys.length === 0) return { file };
  return { detail: clip(JSON.stringify(data, null, 2)), file };
};

// "Allow for this quest" covers the same kind of call, not the whole tool: allowing `ls` must not
// also allow a later `git push`. Shell commands are matched on their first two words.
const COMMAND_WORDS = 2;
export const allowKey = (toolName: string, input: unknown): string => {
  const command = (input as { command?: unknown } | undefined)?.command;
  if (toolName !== 'Bash' || typeof command !== 'string') return toolName;
  return `Bash:${command.trim().split(/\s+/).slice(0, COMMAND_WORDS).join(' ')}`;
};

export class ApprovalBroker {
  readonly token = randomBytes(24).toString('hex');
  port = 0;
  private server: Server | undefined;
  private pending = new Map<string, PendingType>();
  private questAllows = new Map<string, Set<string>>();

  constructor(
    private readonly creatureForQuest: (questId: string) => string | undefined,
    private readonly onChange: () => void,
    private readonly onAsk: (request: AskRequestType) => Promise<string>,
    private readonly onSchedule: (request: ScheduleToolRequestType) => string = () => 'Scheduling is not available.',
  ) {}

  start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.headers[AUTH_HEADER] !== this.token) {
        res.writeHead(404).end();
        return;
      }
      if (req.url === ASK_ROUTE) {
        try {
          const answer = await this.onAsk(JSON.parse(await readBody(req)) as AskRequestType);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer }));
        } catch (error) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer: `Could not ask: ${(error as Error).message}` }));
        }
        return;
      }
      if (req.url === SCHEDULE_ROUTE) {
        try {
          const answer = this.onSchedule(JSON.parse(await readBody(req)) as ScheduleToolRequestType);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer }));
        } catch (error) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer: `Could not schedule: ${(error as Error).message}` }));
        }
        return;
      }
      if (req.url !== ROUTE) {
        res.writeHead(404).end();
        return;
      }
      try {
        const body = JSON.parse(await readBody(req)) as ApprovalRequestType;
        const outcome = await this.request(body);
        const payload = permissionPayload(body.input, outcome, !!readQuestions(body.tool_name, body.input));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
      } catch (error) {
        res.writeHead(500).end(JSON.stringify({ behavior: 'deny', message: (error as Error).message }));
      }
    });
    return new Promise((resolve) => {
      this.server?.listen(0, HOST, () => {
        this.port = (this.server?.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  private request(body: ApprovalRequestType): Promise<OutcomeType> {
    const questions = readQuestions(body.tool_name, body.input);
    // A question always needs an answer, so "allow for this quest" never skips one.
    if (!questions && this.questAllows.get(body.questId)?.has(allowKey(body.tool_name, body.input))) return Promise.resolve({ decision: Decision.ALLOW });
    return new Promise((resolve) => {
      const approval: ApprovalType = {
        id: randomUUID(),
        questId: body.questId,
        creatureId: this.creatureForQuest(body.questId) ?? '',
        toolName: body.tool_name,
        summary: questions ? questions.map((item) => item.question).join('\n') : summarizeToolInput(body.tool_name, body.input),
        at: Date.now(),
        ...(questions ? { questions } : {}),
      };
      this.pending.set(approval.id, { approval, input: body.input, resolve });
      this.onChange();
    });
  }

  decide(id: string, decision: DecisionType, answers?: Record<string, string>): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (decision === Decision.ALLOW_QUEST && !entry.approval.questions) {
      const set = this.questAllows.get(entry.approval.questId) ?? new Set<string>();
      set.add(allowKey(entry.approval.toolName, entry.input));
      this.questAllows.set(entry.approval.questId, set);
    }
    this.pending.delete(id);
    entry.resolve({ decision, answers });
    this.onChange();
  }

  denyAllForQuest(questId: string): void {
    Array.from(this.pending.values())
      .filter((entry) => entry.approval.questId === questId)
      .forEach((entry) => this.decide(entry.approval.id, Decision.DENY));
    this.questAllows.delete(questId);
  }

  hasPendingForQuest(questId: string): boolean {
    return Array.from(this.pending.values()).some((entry) => entry.approval.questId === questId);
  }

  list(): ApprovalType[] {
    return Array.from(this.pending.values()).map((entry) => entry.approval);
  }

  stop(): void {
    this.server?.close();
  }
}
