/**
 * An error for a log line: its class, its code, its message made safe, and the first frames of its stack
 * (B-2026-12-04-1: a scan error was logged as a bare `TypeError`, its cause lost).
 *
 * Which messages: by default only those whose words are the runtime's or the platform's, never a value of
 * the data: a built-in class (`TypeError`, `SyntaxError`, …) in the runtime's own phrasing (a fetch, a JSON parse, a
 * code fault: `RUNTIME`), a system error (a code such as `ECONNRESET`), an abort or timeout, a pryv API error
 * (reduced to its method and error id: the server's message names what it is about, `Unknown user "alice"`), and
 * `HDSLibError` / `CmcRelationshipError` (checks written without values). Any other error's message may carry
 * content (an application's error about a document), as may a thrown value that is no error: its class, code and
 * frames only, unless the caller passes `anyMessage` for errors that are its own.
 *
 * A message kept still loses its values: V8's JSON excerpt (but the start of a markup page), a URL (it holds the
 * token), a quoted value (a method name and one or two characters excepted), a long run with a digit (a token, an
 * id), an address with `@`, and a host's labels before its last two (a user's subdomain). Frames are
 * `function (file:line)`, the path cut at `node_modules/` or the working directory, Node's internals skipped.
 * Provisional, Fable's review, D64.
 */

const MAX_MESSAGE = 240;
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const SYSTEM_CODE = /^(E[A-Z0-9_]{2,40}|ERR_[A-Z0-9_]{2,60}|UND_ERR_[A-Z0-9_]{2,40})$/;
const PRYV_API = /^Error for api method: "([A-Za-z][\w.]{0,63})" >> ([A-Za-z][\w-]{0,47})/;
const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>]*/gi;
const QUOTED = /(["'`])([^"'`]*?)\1/g;
const METHOD = /^[a-z]+(\.[a-zA-Z]+)+$/;
const AT = /[^\s@"'`,;()<>]+@[^\s@"'`,;()<>]+/g;
/** A token, an event id: a long run with a digit in it (an error id such as `unknown-referenced-resource` has none). */
const LONG = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g;
/** A host of three labels or more: on a platform of user subdomains, the first label is a username. */
const HOST = /\b(?:[a-z0-9-]+\.)+([a-z0-9-]+\.[a-z]{2,})\b/gi;
const BUILT_IN = [TypeError, SyntaxError, RangeError, ReferenceError, URIError, EvalError];
/**
 * A built-in error's message is kept only in the runtime's own phrasing: a library's `TypeError` or `RangeError` can
 * interpolate a value it was given (a date or a unit read from a document) without quotes.
 */
const RUNTIME = new RegExp('^(' + [
  'fetch failed', 'terminated', 'other side closed', 'Body is unusable', 'Invalid URL', 'Failed to parse URL',
  'Cannot (read|set) properties of (undefined|null)', '[\\w$.[\\]]{1,80} is not (a function|iterable|defined|a constructor)',
  '(Unexpected|Unterminated|Expected|Bad control|Bad escaped|Exponent part|No number) .{0,80}(JSON|input|position)',
  'Unexpected end of JSON input', 'The operation was aborted', 'This operation was aborted', 'The operation timed out',
  'Maximum call stack size exceeded', 'Invalid array length', 'Invalid time value'
].join('|') + ')');
const AUTHORED = new Set(['HDSLibError', 'CmcRelationshipError', 'AbortError', 'TimeoutError']);

/**
 * V8's JSON error quotes the body around the fault (`Unexpected token '}', "{"name":"alice",}" is not valid JSON`): the
 * quoted pairing cannot be trusted on it (fable's review). The excerpt goes, but the start of a markup page (an HTML answer
 * instead of JSON says what failed).
 */
function jsonExcerpt (m: string): string {
  const at = m.indexOf(', "');
  if (at < 0 || !/is not valid JSON$/.test(m)) return m;
  const excerpt = m.slice(at + 3);
  return `${m.slice(0, at)}, "${/^<[!a-zA-Z]/.test(excerpt) ? excerpt.slice(0, 10).replace(/["'`]/g, '') : '…'}"... is not valid JSON`;
}

/** The message, its values removed (see the module's comment). */
export function safeMessage (e: unknown): string {
  const message = (e as { message?: unknown } | null | undefined)?.message;
  // an object with no message says nothing as a string (`[object Object]`)
  const raw = typeof message === 'string' ? message : e != null && typeof e === 'object' ? '' : String(e);
  let m = raw.split('\n')[0] ?? '';
  const api = PRYV_API.exec(m);
  if (api != null) return `Error for api method: "${api[1]}" >> ${api[2]}`;
  m = jsonExcerpt(m);
  m = m.replace(URL_RE, '<url>');
  m = m.replace(QUOTED, (all, q: string, inner: string) => {
    if (inner.length <= 2 || METHOD.test(inner)) return all;
    if (/^<[!a-zA-Z]/.test(inner)) return `${q}${inner.slice(0, 10)}${q}`;
    return `${q}…${q}`;
  });
  m = m.replace(AT, '<redacted>').replace(LONG, '<redacted>');
  m = m.replace(HOST, (_all, lastTwo: string) => `*.${lastTwo}`);
  return m.length > MAX_MESSAGE ? m.slice(0, MAX_MESSAGE) + '…' : m;
}

/** The error's API or system code: the core's error id (as lib-js carries it), else `code`. */
export function errorId (e: unknown): string | undefined {
  type Inner = { id?: unknown; error?: { id?: unknown } };
  const err = e as { id?: unknown; innerObject?: Inner; response?: { body?: Inner }; code?: unknown } | null | undefined;
  for (const v of [err?.id, err?.innerObject?.id, err?.innerObject?.error?.id, err?.response?.body?.error?.id, err?.code]) {
    if (typeof v === 'string' && (ID.test(v) || SYSTEM_CODE.test(v))) return v;
  }
  return undefined;
}

/** The error's class: its `name` (`SyntaxError`, `PryvError`), else its constructor's when `name` is the plain `Error`. */
function className (e: object): string {
  const err = e as { name?: unknown; constructor?: { name?: unknown } };
  const name = typeof err.name === 'string' && ID.test(err.name) ? err.name : undefined;
  const ctor = typeof err.constructor?.name === 'string' && ID.test(err.constructor.name) ? err.constructor.name : undefined;
  if (name !== undefined && name !== 'Error') return name;
  return ctor ?? name ?? 'Error';
}

/** Whether the message's words are the runtime's or the platform's (see the module's comment). */
export function messageIsSafe (e: unknown): boolean {
  if (e == null || typeof e !== 'object') return false;
  const err = e as { code?: unknown; cause?: { code?: unknown } | null; message?: unknown };
  const message = typeof err.message === 'string' ? err.message : '';
  if (BUILT_IN.some(C => e instanceof C) && RUNTIME.test(message)) return true;
  if (AUTHORED.has(className(e))) return true;
  if (PRYV_API.test(message)) return true;
  return [err.code, err.cause?.code].some(c => typeof c === 'string' && SYSTEM_CODE.test(c));
}

/** Shortens a frame's path: from `node_modules/` (the package), else from the working directory. */
function shortPath (p: string, cwd: string): string {
  const path = p.replace(/^file:\/\//, '');
  const nm = path.lastIndexOf('node_modules/');
  if (nm >= 0) return path.slice(nm + 'node_modules/'.length);
  if (cwd !== '' && path.startsWith(cwd + '/')) return path.slice(cwd.length + 1);
  return path.split('/').slice(-2).join('/');
}

/** A package of HDS's own (its frames are the ones that tell which of our calls failed). */
const OWN_PACKAGE = /^(lib-bridge-js|hds-[\w-]+|bridge-[\w-]+)\//;

/**
 * Up to `n` frames of the stack: where it was thrown, then our own code's frames (outside `node_modules`, or in an
 * HDS package), else the next ones. Node's internals and anonymous frames are skipped.
 */
export function topFrames (e: unknown, n = 3): string[] {
  const stack = (e as { stack?: unknown } | null | undefined)?.stack;
  if (typeof stack !== 'string' || n < 1) return [];
  let cwd = '';
  try { cwd = process.cwd(); } catch { /* none */ }
  const all: Array<{ text: string, own: boolean }> = [];
  for (const line of stack.split('\n').slice(1)) {
    const f = /^\s*at (?:(.+?) \()?(.+?):(\d+):\d+\)?$/.exec(line);
    if (f == null) continue;
    const [, fn] = f;
    const row = f[3];
    // an anonymous async frame: `at async file:///app/src/x.ts:3:1`
    const file = f[2]?.replace(/^async /, '');
    if (file == null || row == null || file.startsWith('node:') || file === '<anonymous>' || file === 'native') continue;
    const name = fn != null && /^[\w$.<> ]{1,80}$/.test(fn) ? `${fn} ` : '';
    const path = shortPath(file, cwd);
    all.push({ text: `${name}(${path}:${row})`, own: !file.includes('node_modules/') || OWN_PACKAGE.test(path) });
  }
  if (all.length === 0) return [];
  const rest = all.slice(1);
  const picked = [...rest.filter(f => f.own), ...rest.filter(f => !f.own)].slice(0, n - 1);
  // in the stack's order
  return [all[0]!, ...rest.filter(f => picked.includes(f))].map(f => f.text);
}

export interface ErrorDetailOptions {
  /** How many frames (default 3). */
  frames?: number;
  /** The message of any error, made safe: for a caller whose errors are its own (their messages hold no data). */
  anyMessage?: boolean;
}

/**
 * One line for a log: `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON HTTP 404
 * [at Connection._post (pryv/src/Connection.js:284) < …]`. Class and code first, then the message made safe (when
 * `messageIsSafe`, or `anyMessage`), the network code of its cause, the HTTP status, and the first frames.
 */
export function errorDetail (e: unknown, opts: ErrorDetailOptions = {}): string {
  if (e == null) return String(e);
  // a thrown value that is no error: its type, unless the caller owns its errors
  if (typeof e !== 'object' && typeof e !== 'function') return opts.anyMessage === true ? safeMessage(e) : typeof e;
  const err = e as { cause?: { code?: unknown } | null; status?: unknown; response?: { status?: unknown } };
  const cls = className(e);
  const id = errorId(e);
  const message = opts.anyMessage === true || messageIsSafe(e) ? safeMessage(e) : '';
  const cause = err.cause?.code;
  const status = typeof err.status === 'number' ? err.status : err.response?.status;
  const at = topFrames(e, opts.frames ?? 3);
  return `${cls}${id != null && id !== cls ? ` ${id}` : ''}` +
    `${message !== '' && message !== cls ? `: ${message}` : ''}` +
    `${typeof cause === 'string' && SYSTEM_CODE.test(cause) ? ` (${cause})` : ''}` +
    `${typeof status === 'number' ? ` HTTP ${status}` : ''}` +
    `${at.length > 0 ? ` [at ${at.join(' < ')}]` : ''}`;
}
