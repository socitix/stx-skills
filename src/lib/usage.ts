/**
 * Claude token usage — read from Claude Code's own transcripts, kept in
 * <workforceHome>/workspaces-stat.jsonl.
 *
 * Source: Claude Code writes every session to
 *   <config>/projects/<encoded-start-cwd>/<session>.jsonl
 *   <config>/projects/<encoded-start-cwd>/<session>/subagents/<agent>.jsonl
 * Each API response is one or more `type:"assistant"` lines carrying
 * message.usage, the request's cwd, gitBranch, sessionId, requestId, model and
 * timestamp. Nothing has to hook into Claude Code to get this — we only read it.
 *
 * Two traps this module exists to avoid:
 *   1. One response is split over several lines (one per content block), each
 *      with its own uuid and the SAME usage. Dedup is by message.id + requestId,
 *      never by line uuid (that over-counts ~2-3x).
 *   2. The transcript folder is named after the cwd the session STARTED in. A
 *      session started in the main checkout that cd's into a worktree keeps
 *      writing there. Attribution therefore uses each line's own `cwd`, never
 *      the folder name.
 *
 * Transcripts are pruned after Claude Code's cleanupPeriodDays (default 30), so
 * syncStat() copies every request into workspaces-stat.jsonl, which lives as long
 * as the stx-workforce setup does. Sync is idempotent (keyed by request) and
 * guarded by a lock file, so any number of panes may run it at once.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getWorkforceHome } from './settings';
import { attribute, loadWorkforce, Workforce } from './workforce';

export const STAT_VERSION = 1;

export interface TokenCounts {
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

/** One deduplicated Claude API request, as read from a transcript. */
export interface RequestRecord extends TokenCounts {
  k: string; // dedup key: message.id|requestId
  ts: string; // ISO timestamp (UTC)
  day: string; // local calendar day, YYYY-MM-DD
  session_id: string | null;
  session_name: string | null; // `claude -n <name>` / /rename
  agent_id: string | null; // subagent transcript id, null for the main session
  model: string | null;
  cwd: string;
  repo: string; // cwd with any /.claude/worktrees/<name> suffix removed
  worktree: string | null; // <name> from /.claude/worktrees/<name>
  branch: string | null;
}

/** A line of workspaces-stat.jsonl. */
export interface StatLine extends RequestRecord {
  v: number;
  workspace_id: string | null;
  workspace: string | null;
  pane: string | null;
}

export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

export function projectsDir(): string {
  return path.join(claudeConfigDir(), 'projects');
}

/** Local calendar day (YYYY-MM-DD) of an instant. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Start of a local day as epoch ms. */
export function dayStartMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

export function splitWorktree(cwd: string): { repo: string; worktree: string | null } {
  const marker = `${path.sep}.claude${path.sep}worktrees${path.sep}`;
  const bare = marker.slice(0, -1);
  if (cwd.endsWith(bare)) return { repo: cwd.slice(0, -bare.length), worktree: null };
  const i = cwd.indexOf(marker);
  if (i < 0) return { repo: cwd, worktree: null };
  return { repo: cwd.slice(0, i), worktree: cwd.slice(i + marker.length).split(path.sep)[0] || null };
}

export function totalOf(t: TokenCounts): number {
  return t.input + t.cache_write + t.cache_read + t.output;
}

export function zeroCounts(): TokenCounts {
  return { input: 0, cache_write: 0, cache_read: 0, output: 0 };
}

export function addCounts(into: TokenCounts, from: TokenCounts): void {
  into.input += from.input;
  into.cache_write += from.cache_write;
  into.cache_read += from.cache_read;
  into.output += from.output;
}

// -----------------------------------------------------------------------------
// Transcript scanning
// -----------------------------------------------------------------------------

interface TranscriptFile {
  file: string;
  /** For subagent files: the parent session transcript, where the session name lives. */
  parent: string | null;
  agentId: string | null;
  mtimeMs: number;
}

/** Every transcript file under projects/, optionally only those modified at/after `sinceMs`. */
export function listTranscripts(sinceMs = 0): TranscriptFile[] {
  const root = projectsDir();
  const out: TranscriptFile[] = [];
  let projects: fs.Dirent[] = [];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  const push = (file: string, parent: string | null, agentId: string | null) => {
    try {
      const mtimeMs = fs.statSync(file).mtimeMs;
      if (mtimeMs >= sinceMs) out.push({ file, parent, agentId, mtimeMs });
    } catch {
      /* vanished */
    }
  };
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        push(path.join(dir, e.name), null, null);
      } else if (e.isDirectory()) {
        const subDir = path.join(dir, e.name, 'subagents');
        let subs: string[] = [];
        try {
          subs = fs.readdirSync(subDir);
        } catch {
          continue;
        }
        const parent = path.join(dir, `${e.name}.jsonl`);
        for (const s of subs) {
          if (s.endsWith('.jsonl')) push(path.join(subDir, s), parent, s.replace(/\.jsonl$/, ''));
        }
      }
    }
  }
  return out;
}

type Line = {
  type?: string;
  uuid?: string;
  requestId?: string;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  customTitle?: string;
  agentName?: string;
  message?: { id?: string; model?: string; usage?: Record<string, unknown> };
};

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Last `claude -n` / /rename name recorded in a session transcript. */
function sessionNameOf(file: string, cache: Map<string, string | null>): string | null {
  if (cache.has(file)) return cache.get(file)!;
  let name: string | null = null;
  try {
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('"custom-title"') || content.includes('"agent-name"')) {
      for (const raw of content.split('\n')) {
        if (!raw.includes('"custom-title"') && !raw.includes('"agent-name"')) continue;
        try {
          const o = JSON.parse(raw) as Line;
          const n = o.type === 'custom-title' ? o.customTitle : o.type === 'agent-name' ? o.agentName : undefined;
          if (typeof n === 'string' && n.trim()) name = n.trim();
        } catch {
          /* skip */
        }
      }
    }
  } catch {
    /* unreadable */
  }
  cache.set(file, name);
  return name;
}

/**
 * Read transcripts and return one record per API request, deduplicated.
 * `sinceMs` skips files not modified since then (their requests are older).
 * `skipKeys` drops requests already known (e.g. already in the stat file).
 */
export function readRequests(opts: { sinceMs?: number; skipKeys?: Set<string> } = {}): RequestRecord[] {
  const files = listTranscripts(opts.sinceMs ?? 0);
  const names = new Map<string, string | null>();
  const seen = new Set<string>(opts.skipKeys ?? []);
  const out: RequestRecord[] = [];

  for (const tf of files) {
    let content: string;
    try {
      content = fs.readFileSync(tf.file, 'utf8');
    } catch {
      continue;
    }
    const sessionName = sessionNameOf(tf.parent ?? tf.file, names);
    for (const raw of content.split('\n')) {
      if (!raw.includes('"usage"')) continue;
      let o: Line;
      try {
        o = JSON.parse(raw);
      } catch {
        continue;
      }
      if (o.type !== 'assistant' || !o.message?.usage || !o.timestamp) continue;
      const k = o.message.id || o.requestId ? `${o.message.id ?? ''}|${o.requestId ?? ''}` : `uuid|${o.uuid ?? ''}`;
      if (seen.has(k)) continue;
      const u = o.message.usage;
      const counts: TokenCounts = {
        input: num(u.input_tokens),
        cache_write: num(u.cache_creation_input_tokens),
        cache_read: num(u.cache_read_input_tokens),
        output: num(u.output_tokens),
      };
      if (totalOf(counts) === 0) continue; // synthetic / error placeholders
      seen.add(k);
      const ts = new Date(o.timestamp);
      if (Number.isNaN(ts.getTime())) continue;
      const cwd = o.cwd ?? '';
      const { repo, worktree } = splitWorktree(cwd);
      out.push({
        k,
        ts: ts.toISOString(),
        day: localDay(ts),
        session_id: o.sessionId ?? null,
        session_name: sessionName,
        agent_id: tf.agentId,
        model: o.message.model ?? null,
        cwd,
        repo,
        worktree,
        branch: o.gitBranch ?? null,
        ...counts,
      });
    }
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts));
  return out;
}

// -----------------------------------------------------------------------------
// workspaces-stat.jsonl
// -----------------------------------------------------------------------------

const LOCK_STALE_MS = 120_000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock<T>(target: string, fn: () => T): T {
  const lock = `${target}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      fs.closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (attempt >= 150) throw new Error(`${lock} is held by another sync (waited 30s)`);
      sleep(200);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Keys already in the stat file, and its newest request time. */
function statIndex(statPath: string): { keys: Set<string>; newestMs: number } {
  const keys = new Set<string>();
  let newest = '';
  let content = '';
  try {
    content = fs.readFileSync(statPath, 'utf8');
  } catch {
    return { keys, newestMs: 0 };
  }
  const re = /"k":"((?:[^"\\]|\\.)*)","ts":"([^"]+)"/;
  for (const line of content.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    keys.add(JSON.parse(`"${m[1]}"`));
    if (m[2] > newest) newest = m[2];
  }
  return { keys, newestMs: newest ? Date.parse(newest) : 0 };
}

export interface SyncResult {
  statPath: string;
  added: number;
  known: number;
  scannedSinceMs: number;
}

/** Margin for files that were mid-write during the previous sync. */
const RESCAN_MARGIN_MS = 15 * 60_000;

/** Copy every request not yet recorded from the transcripts into workspaces-stat.jsonl. */
export function syncStat(wf: Workforce): SyncResult {
  return withLock(wf.statPath, () => {
    const { keys, newestMs } = statIndex(wf.statPath);
    const sinceMs = newestMs ? newestMs - RESCAN_MARGIN_MS : 0;
    const fresh = readRequests({ sinceMs, skipKeys: keys });
    if (fresh.length) {
      const lines = fresh.map(r => {
        const a = attribute(wf, r.cwd, r.session_name);
        // k and ts first: statIndex() reads them with a cheap regex instead of JSON.parse.
        const { k, ts, ...rest } = r;
        const line: StatLine = { k, ts, v: STAT_VERSION, ...rest, ...a };
        return JSON.stringify(line);
      });
      fs.appendFileSync(wf.statPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    return { statPath: wf.statPath, added: fresh.length, known: keys.size, scannedSinceMs: sinceMs };
  });
}

/** Read stat lines, optionally only days in [fromDay, toDay]. */
export function readStat(statPath: string, fromDay?: string, toDay?: string): StatLine[] {
  let content = '';
  try {
    content = fs.readFileSync(statPath, 'utf8');
  } catch {
    return [];
  }
  const out: StatLine[] = [];
  for (const raw of content.split('\n')) {
    if (!raw.trim()) continue;
    let o: StatLine;
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    if (fromDay && o.day < fromDay) continue;
    if (toDay && o.day > toDay) continue;
    out.push(o);
  }
  return out;
}

// -----------------------------------------------------------------------------
// Worktree / branch spend (used by /stx-worktree-report and /stx-pr-merge)
// -----------------------------------------------------------------------------

export interface WorktreeSpend {
  tokens: TokenCounts & { total: number };
  requests: number;
  sessions: number;
  subagents: number;
  first: string | null;
  last: string | null;
  by_model: Record<string, number>;
  source: 'workspaces-stat' | 'transcripts';
}

function isUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

/**
 * Everything spent on one worktree: requests whose cwd is inside it, plus requests
 * on its branch from the repo's main checkout (sessions that never cd'd in).
 */
export function worktreeSpend(
  rows: Array<RequestRecord>,
  worktreePath: string,
  branch: string | null,
  source: WorktreeSpend['source'],
): WorktreeSpend {
  const wt = path.resolve(worktreePath);
  const { repo } = splitWorktree(wt);
  const isMainCheckout = repo === wt;
  const tokens = zeroCounts();
  const sessions = new Set<string>();
  const agents = new Set<string>();
  const byModel: Record<string, number> = {};
  let first: string | null = null;
  let last: string | null = null;
  let requests = 0;

  for (const r of rows) {
    const inside = r.cwd && isUnder(r.cwd, wt) && (isMainCheckout ? r.worktree === null : true);
    const onBranch = !!branch && r.branch === branch && r.cwd !== '' && r.repo === repo;
    if (!inside && !onBranch) continue;
    requests++;
    addCounts(tokens, r);
    if (r.agent_id) agents.add(r.agent_id);
    else if (r.session_id) sessions.add(r.session_id);
    const m = r.model ?? 'unknown';
    byModel[m] = (byModel[m] ?? 0) + totalOf(r);
    if (!first || r.ts < first) first = r.ts;
    if (!last || r.ts > last) last = r.ts;
  }
  return {
    tokens: { ...tokens, total: totalOf(tokens) },
    requests,
    sessions: sessions.size,
    subagents: agents.size,
    first,
    last,
    by_model: byModel,
    source,
  };
}

/** Format a token count as e.g. "4.18M" / "12.3K". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

// -----------------------------------------------------------------------------
// One entry point for every reader
// -----------------------------------------------------------------------------

export interface LoadedUsage {
  rows: StatLine[];
  source: 'workspaces-stat' | 'transcripts';
  workforce: Workforce | null;
  sync: SyncResult | null;
  /** Why the persistent store was not used (not connected, or it failed). */
  notice: string | null;
}

/**
 * Connected (workforceHome set): sync transcripts into workspaces-stat.jsonl, then
 * read it — history survives Claude Code's transcript pruning.
 * Not connected: read the transcripts directly (last ~30 days only), unattributed.
 */
export function loadUsage(opts: { fromDay?: string; toDay?: string; sync?: boolean } = {}): LoadedUsage {
  const home = getWorkforceHome();
  if (home) {
    try {
      const wf = loadWorkforce(home);
      const sync = opts.sync === false ? null : syncStat(wf);
      return { rows: readStat(wf.statPath, opts.fromDay, opts.toDay), source: 'workspaces-stat', workforce: wf, sync, notice: null };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return { ...fromTranscripts(opts), notice: `workforceHome is set to ${home} but could not be used (${why}).` };
    }
  }
  return { ...fromTranscripts(opts), notice: 'not-connected' };
}

function fromTranscripts(opts: { fromDay?: string; toDay?: string }): Omit<LoadedUsage, 'notice'> {
  const sinceMs = opts.fromDay ? dayStartMs(opts.fromDay) : 0;
  const rows = readRequests({ sinceMs })
    .filter(r => (!opts.fromDay || r.day >= opts.fromDay) && (!opts.toDay || r.day <= opts.toDay))
    .map(r => ({ ...r, v: STAT_VERSION, workspace_id: null, workspace: null, pane: null }));
  return { rows, source: 'transcripts', workforce: null, sync: null };
}
