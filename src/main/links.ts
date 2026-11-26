import { accessSync, constants, existsSync, statSync } from 'fs';
import { homedir } from 'os';
import { extname, isAbsolute, join, resolve } from 'path';
import { shell } from 'electron';
import { expandHome } from './paths';

// Editors that open "<scheme>://file/<path>:<line>:<col>", in the order we pick them when several are installed.
const EDITORS: { id: string; app: string; scheme: string }[] = [
  { id: 'cursor', app: 'Cursor.app', scheme: 'cursor' },
  { id: 'vscode', app: 'Visual Studio Code.app', scheme: 'vscode' },
  { id: 'windsurf', app: 'Windsurf.app', scheme: 'windsurf' },
  { id: 'antigravity', app: 'Antigravity.app', scheme: 'antigravity' },
  { id: 'zed', app: 'Zed.app', scheme: 'zed' },
  { id: 'vscode-insiders', app: 'Visual Studio Code - Insiders.app', scheme: 'vscode-insiders' },
  { id: 'vscodium', app: 'VSCodium.app', scheme: 'vscodium' },
];
const NO_EDITOR = new Set(['none', 'off', 'default', 'finder']);

// Files an editor can't show usefully; these keep opening in their own app.
const NOT_TEXT_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.bmp', '.tiff', '.ico', '.pdf', '.mp4', '.mov', '.m4v', '.webm', '.mp3', '.wav', '.m4a',
  '.zip', '.gz', '.tgz', '.dmg', '.pkg', '.mpkg', '.app', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.key', '.numbers', '.pages', '.sketch', '.fig',
]);

const installed = (app: string): boolean => [join('/Applications', app), join(homedir(), 'Applications', app)].some((path) => existsSync(path));

// profile.yaml `editor:` picks one (cursor, vscode, zed, ...; "none" keeps the system default); otherwise the first one installed.
export const pickEditor = (preferred?: string): { id: string; scheme: string } | undefined => {
  const wanted = preferred?.trim().toLowerCase();
  if (wanted && NO_EDITOR.has(wanted)) return undefined;
  const named = wanted ? EDITORS.find((editor) => editor.id === wanted || editor.scheme === wanted) : undefined;
  if (named) return named;
  return EDITORS.find((editor) => installed(editor.app));
};

// "src/a.ts:12:3", "a.ts#L12" or "file:///a.ts#L12-L20" -> line 12, column 3.
const lineOf = (target: string): { line?: number; column?: number } => {
  const hash = /#L(\d+)/i.exec(target);
  if (hash) return { line: Number(hash[1]) };
  const colon = /:(\d+)(?::(\d+)|-\d+)?$/.exec(target.trim());
  return colon ? { line: Number(colon[1]), column: colon[2] ? Number(colon[2]) : undefined } : {};
};

// Opening these would run code, so a click on them only reveals them in Finder.
const RUNNABLE_EXT = new Set([
  '.app', '.command', '.tool', '.sh', '.bash', '.zsh', '.csh', '.fish', '.py', '.rb', '.pl', '.js', '.mjs', '.cjs',
  '.scpt', '.scptd', '.applescript', '.workflow', '.action', '.pkg', '.mpkg', '.dmg', '.terminal', '.jar', '.webloc', '.inetloc', '.fileloc',
]);

const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// Turns what a creature wrote ("file:///a/b.md#L3", "~/x", "src/y.ts") into an absolute path.
const toPath = (target: string, bases: string[]): string | undefined => {
  let value = target.trim();
  if (value.startsWith('file://')) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return undefined;
    }
  } else {
    value = value.replace(/#.*$/, '').replace(/:\d+(?:[:-]\d+)?$/, '');
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep as written
    }
  }
  if (value === '~' || value.startsWith('~/')) value = expandHome(value);
  if (isAbsolute(value)) return existsSync(value) ? value : undefined;
  return bases.map((base) => resolve(base, value)).find((candidate) => existsSync(candidate));
};

export type OpenLocalResultType = { ok: boolean; path?: string; revealed?: boolean; error?: string };

export const openLocal = async (target: string, bases: string[], preferredEditor?: string): Promise<OpenLocalResultType> => {
  const path = toPath(target, bases);
  if (!path) return { ok: false, error: `Not found: ${target}` };
  const isDir = statSync(path).isDirectory();
  // Code references open in the editor at the line, the way they do from a terminal. An editor only
  // shows the file, so this is safe for scripts too.
  const editor = isDir || NOT_TEXT_EXT.has(extname(path).toLowerCase()) ? undefined : pickEditor(preferredEditor);
  if (editor) {
    const { line, column } = lineOf(target);
    const at = line ? `:${line}${column ? `:${column}` : ''}` : '';
    try {
      await shell.openExternal(`${editor.scheme}://file${encodeURI(path)}${at}`);
      return { ok: true, path };
    } catch {
      // The editor's link handler is missing; fall back to the system default below.
    }
  }
  const runnable = RUNNABLE_EXT.has(extname(path).toLowerCase()) || (!isDir && isExecutable(path));
  if (runnable) {
    shell.showItemInFolder(path);
    return { ok: true, path, revealed: true };
  }
  const error = await shell.openPath(path);
  return error ? { ok: false, path, error } : { ok: true, path };
};
