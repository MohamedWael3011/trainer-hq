import { memo, useCallback, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import './styles.css';

type PropsType = {
  text: string;
  baseDir?: string;
};

const COPIED_MS = 1400;
const LANGUAGE_CLASS = /language-([\w-]+)/;

const CodeBlock = ({ children }: { children?: ReactNode }) => {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const child = Array.isArray(children) ? children[0] : children;
  const className = (child as { props?: { className?: string } } | undefined)?.props?.className ?? '';
  const language = className.match(LANGUAGE_CLASS)?.[1];

  const copy = useCallback(() => {
    const text = ref.current?.innerText ?? '';
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_MS);
    });
  }, []);

  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{language ?? 'text'}</span>
        <button className="md-copy" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <pre ref={ref}>{children}</pre>
    </div>
  );
};

const WEB_LINK = /^(https?:|mailto:)/i;
// Inline code that is clearly a local path, e.g. `/Users/me/app/README.md` or `~/notes.md`.
const LOCAL_PATH = /^(~\/|\/)[^\s`]+$/;
// A code reference the way Claude Code writes them: `src/app.ts:42`, `./lib/x.py`, `README.md`, `app.ts:12:4`.
const CODE_REF = /^(?:~\/|\.{0,2}\/)?(?:[\w@+-][\w@.+-]*\/)*[\w@+-][\w@.+-]*\.([A-Za-z][A-Za-z0-9]{0,9})(?::\d+(?:[:-]\d+)?)?$/;
const HAS_LINE = /:\d+(?:[:-]\d+)?$/;
const CODE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'mdx', 'yaml', 'yml', 'toml', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'm', 'mm', 'c', 'h', 'cpp', 'hpp', 'cs',
  'css', 'scss', 'less', 'html', 'vue', 'svelte', 'sh', 'zsh', 'sql', 'graphql', 'proto', 'xml', 'gradle', 'php', 'dart', 'lua', 'ex', 'exs', 'txt', 'env', 'lock',
]);

const isCodeRef = (text: string): boolean => {
  const match = CODE_REF.exec(text);
  if (!match) return false;
  return text.includes('/') || HAS_LINE.test(text) || CODE_EXT.has(match[1].toLowerCase());
};

// Paths in plain text: needs a folder ("src/app.ts") or a line ("app.ts:42") so prose like "e.g." never matches.
const TEXT_REF = /(?<![\w@.:/~-])((?:~\/|\.{0,2}\/)?(?:[\w@+-][\w@.+-]*\/)+[\w@+-][\w@.+-]*\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:[:-]\d+)?)?|[\w@+-][\w@.+-]*\.[A-Za-z][A-Za-z0-9]{0,9}:\d+(?:[:-]\d+)?)(?![\w/])/g;
const SKIP_TAGS = new Set(['a', 'code', 'pre']);

type HastNodeType = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNodeType[] };

const linkTextRefs = (node: HastNodeType): void => {
  if (!node.children || (node.tagName && SKIP_TAGS.has(node.tagName))) return;
  node.children = node.children.flatMap((child) => {
    if (child.type !== 'text' || !child.value) {
      linkTextRefs(child);
      return [child];
    }
    const parts: HastNodeType[] = [];
    let last = 0;
    child.value.replace(TEXT_REF, (match: string, _ref: string, offset: number) => {
      if (offset > last) parts.push({ type: 'text', value: child.value!.slice(last, offset) });
      parts.push({ type: 'element', tagName: 'a', properties: { href: match, className: ['md-ref'] }, children: [{ type: 'text', value: match }] });
      last = offset + match.length;
      return match;
    });
    if (parts.length === 0) return [child];
    if (last < child.value.length) parts.push({ type: 'text', value: child.value.slice(last) });
    return parts;
  });
};

const rehypeCodeRefs = () => (tree: HastNodeType) => linkTextRefs(tree);

const MISSING_MS = 2400;

// Links to local files (file:///..., /abs/path, relative/path:line) open through the main process,
// resolved against the quest's folder, then the vault; code opens in the editor at that line.
const openLocal = (target: string, baseDir?: string, element?: HTMLElement): void => {
  void window.hq.openLocal(target, baseDir).then((result) => {
    if (result.ok || !element) return;
    element.dataset.missing = 'true';
    element.title = result.error ?? 'Not found';
    setTimeout(() => { delete element.dataset.missing; }, MISSING_MS);
  });
};

const makeLink = (baseDir?: string) => ({ href, children, className }: ComponentPropsWithoutRef<'a'>) => {
  if (!href || WEB_LINK.test(href)) return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
  return (
    <a href={href} className={className} title={`Open ${href}`} onClick={(event) => { event.preventDefault(); openLocal(href, baseDir, event.currentTarget); }}>{children}</a>
  );
};

const makeCode = (baseDir?: string) => ({ className, children, node: _node, ...rest }: ComponentPropsWithoutRef<'code'> & { node?: unknown }) => {
  const text = typeof children === 'string' ? children.trim() : '';
  if (className || !(LOCAL_PATH.test(text) || isCodeRef(text))) return <code className={className} {...rest}>{children}</code>;
  return <code className="md-path" title={`Open ${text}`} onClick={(event) => openLocal(text, baseDir, event.currentTarget)} {...rest}>{children}</code>;
};

const Table = ({ children }: ComponentPropsWithoutRef<'table'>) => (
  <div className="md-table"><table>{children}</table></div>
);

const Markdown = ({ text, baseDir }: PropsType) => {
  const components = useMemo<Components>(() => ({ pre: CodeBlock, a: makeLink(baseDir), code: makeCode(baseDir), table: Table }), [baseDir]);
  return (
    <div className="md selectable">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: true, ignoreMissing: true }], rehypeCodeRefs]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
};

export default memo(Markdown);
