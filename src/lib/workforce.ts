/**
 * stx-workforce integration: find the workforce folder, read its workspaces, and
 * say which workspace / pane a Claude request belongs to.
 *
 * The persistent store is three things in the stx-workforce folder:
 *   workspaces.json         stx-workforce's own config (read-only here)
 *   workspaces-stat.jsonl   one line per Claude API request (written by lib/usage)
 *   the Chief of Staff      (COS) — whose sessions are attributed to workspace "COS"
 *
 * Folder resolution is stx-workforce's, not ours: most workspaces do not store a
 * folder, stx-workforce derives it (<workforceBaseFolder>/<repo name>, pane cwd
 * overrides). We import its own `workspace_folder.resolve()` through python3 so
 * the two can never drift; a minimal copy of the default rule is the fallback
 * when python3 or that module is unavailable.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const CONFIG_FILE = 'workspaces.json';
export const STAT_FILE = 'workspaces-stat.jsonl';
export const COS_ID = 'COS';

export interface Pane {
  name: string;
  cwd: string | null;
}

export interface Workspace {
  /** Stable id recorded in workspaces-stat.jsonl: `id`, else the lead_tag code, else the pane prefix, else the name. */
  id: string;
  name: string;
  folder: string | null;
  panes: Pane[];
}

export interface Workforce {
  home: string;
  configPath: string;
  statPath: string;
  baseFolder: string | null;
  cosNames: string[];
  workspaces: Workspace[];
  /** 'stx-workforce' when its own resolver was used, 'fallback' otherwise. */
  resolvedBy: 'stx-workforce' | 'fallback';
}

export interface Attribution {
  workspace_id: string | null;
  workspace: string | null;
  pane: string | null;
}

type RawWorkspace = {
  id?: unknown;
  folder?: unknown;
  lead_tag?: unknown;
  github?: unknown;
  panes?: Array<{ name?: unknown; cwd?: unknown }>;
};
type RawConfig = {
  workforceBaseFolder?: unknown;
  chief_of_staff?: { workspace?: unknown; pane?: unknown };
  workspaces?: Record<string, RawWorkspace>;
};

function expand(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** Read and minimally validate a workspaces.json. Throws with a readable message. */
export function readConfig(configPath: string): RawConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const cfg = parsed as RawConfig;
  if (!cfg || typeof cfg !== 'object' || !cfg.workspaces || typeof cfg.workspaces !== 'object') {
    throw new Error(`${configPath}: no "workspaces" object — not an stx-workforce config`);
  }
  return cfg;
}

/** Accept either the stx-workforce folder or its workspaces.json; return the folder. */
export function normaliseHome(p: string): string {
  const abs = path.resolve(expand(p));
  return path.basename(abs) === CONFIG_FILE ? path.dirname(abs) : abs;
}

function repoName(github: unknown): string | null {
  const url = typeof github === 'string' ? github : (github as { repo_url?: unknown } | null)?.repo_url;
  if (typeof url !== 'string' || !url) return null;
  const last = url.replace(/\/+$/, '').split('/').pop()!.split(':').pop()!;
  return last.replace(/\.git$/, '') || null;
}

/** Same default rule as stx-workforce's workspace_folder.py — used only as a fallback. */
function fallbackResolve(cfg: RawConfig): RawConfig {
  const base = str(cfg.workforceBaseFolder) ? path.resolve(expand(str(cfg.workforceBaseFolder)!)) : null;
  for (const [name, w] of Object.entries(cfg.workspaces ?? {})) {
    let folder = str(w.folder);
    if (!folder && base) folder = path.join(base, repoName(w.github) ?? name.trim().toLowerCase().replace(/ /g, '-'));
    else if (folder && folder.startsWith('~')) folder = expand(folder);
    else if (folder && !path.isAbsolute(folder) && base) folder = path.join(base, folder);
    w.folder = folder ?? undefined;
    for (const p of w.panes ?? []) {
      const c = str(p.cwd);
      if (!c && folder) p.cwd = folder;
      else if (c && c.startsWith('~')) p.cwd = expand(c);
      else if (c && !path.isAbsolute(c) && folder) p.cwd = path.join(folder, c);
    }
  }
  return cfg;
}

/** Ask stx-workforce's own resolver to fill folders; null if it cannot run. */
function workforceResolve(home: string, configPath: string): RawConfig | null {
  if (!fs.existsSync(path.join(home, 'workspace_folder.py'))) return null;
  const code =
    'import sys, json\n' +
    'sys.path.insert(0, sys.argv[1])\n' +
    'import workspace_folder as wf\n' +
    'cfg = wf.resolve(json.load(open(sys.argv[2])))\n' +
    'print(json.dumps(cfg))\n';
  const r = spawnSync('python3', ['-I', '-B', '-c', code, home, configPath], { encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0 || !r.stdout) return null;
  try {
    return JSON.parse(r.stdout) as RawConfig;
  } catch {
    return null;
  }
}

function workspaceId(name: string, w: RawWorkspace): string {
  const explicit = str(w.id);
  if (explicit) return explicit;
  const tag = str(w.lead_tag)?.match(/^\[?\s*([A-Za-z0-9_-]+)/);
  if (tag) return tag[1];
  const prefixes = new Set(
    (w.panes ?? []).map(p => (typeof p.name === 'string' ? p.name.match(/^(.+)-P\d+$/)?.[1] : null)).filter(Boolean),
  );
  if (prefixes.size === 1) return [...prefixes][0] as string;
  return name;
}

/** Load a workforce from its folder (or its workspaces.json). Throws if it is not one. */
export function loadWorkforce(homeOrConfig: string): Workforce {
  const home = normaliseHome(homeOrConfig);
  const configPath = path.join(home, CONFIG_FILE);
  const raw = readConfig(configPath);
  const viaWorkforce = workforceResolve(home, configPath);
  const cfg = viaWorkforce ?? fallbackResolve(raw);

  const cos = raw.chief_of_staff ?? {};
  const cosNames = [str(cos.workspace) ?? 'Chief Of Staff', str(cos.pane) ?? 'COS'];

  const workspaces: Workspace[] = Object.entries(cfg.workspaces ?? {}).map(([name, w]) => ({
    id: workspaceId(name, (raw.workspaces ?? {})[name] ?? w),
    name,
    folder: str(w.folder) ? path.resolve(str(w.folder)!) : null,
    panes: (w.panes ?? [])
      .filter(p => typeof p.name === 'string')
      .map(p => ({ name: p.name as string, cwd: str(p.cwd) ? path.resolve(str(p.cwd)!) : null })),
  }));

  return {
    home,
    configPath,
    statPath: path.join(home, STAT_FILE),
    baseFolder: str(raw.workforceBaseFolder) ? path.resolve(expand(str(raw.workforceBaseFolder)!)) : null,
    cosNames,
    workspaces,
    resolvedBy: viaWorkforce ? 'stx-workforce' : 'fallback',
  };
}

function isUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/**
 * Which workspace / pane a request belongs to.
 *   1. The session's name (`claude -n <PANE>`, as COS starts every pane) names the pane exactly.
 *   2. Otherwise the request's cwd, matched to the deepest workspace folder that contains it.
 * Pane folders shared by several workspaces (e.g. every P4 at the base folder) can only be
 * attributed by rule 1; by cwd alone they stay unattributed rather than guessed.
 */
export function attribute(wf: Workforce, cwd: string, sessionName: string | null): Attribution {
  if (sessionName) {
    if (wf.cosNames.includes(sessionName)) return { workspace_id: COS_ID, workspace: wf.cosNames[0], pane: wf.cosNames[1] };
    for (const w of wf.workspaces) {
      if (w.panes.some(p => p.name === sessionName)) return { workspace_id: w.id, workspace: w.name, pane: sessionName };
    }
  }
  let best: Workspace | null = null;
  for (const w of wf.workspaces) {
    if (!w.folder || !cwd || !isUnder(cwd, w.folder)) continue;
    if (wf.baseFolder && w.folder === wf.baseFolder) continue; // the shared base folder identifies no workspace
    if (!best || w.folder!.length > best.folder!.length) best = w;
  }
  return best ? { workspace_id: best.id, workspace: best.name, pane: null } : { workspace_id: null, workspace: null, pane: null };
}

// -----------------------------------------------------------------------------
// Discovery (used by /stx-connect-workforce)
// -----------------------------------------------------------------------------

export interface Candidate {
  home: string;
  configPath: string;
  valid: boolean;
  error?: string;
  hasBaseFolder: boolean;
  /** The workspace whose folder contains the start directory, if any. */
  listsStartDir: string | null;
  workspaceCount: number;
  modified: string | null;
  isGitCheckout: boolean;
}

function inspectCandidate(configPath: string, startDir: string): Candidate {
  const home = path.dirname(configPath);
  const base: Candidate = {
    home,
    configPath,
    valid: false,
    hasBaseFolder: false,
    listsStartDir: null,
    workspaceCount: 0,
    modified: null,
    isGitCheckout: fs.existsSync(path.join(home, '.git')),
  };
  try {
    base.modified = fs.statSync(configPath).mtime.toISOString();
    const wf = loadWorkforce(home);
    base.valid = true;
    base.hasBaseFolder = wf.baseFolder !== null;
    base.workspaceCount = wf.workspaces.length;
    const hit = attribute(wf, startDir, null);
    base.listsStartDir = hit.workspace;
  } catch (err) {
    base.error = err instanceof Error ? err.message : String(err);
  }
  return base;
}

/**
 * Walk up from `startDir` (up to `levels` parents, and always the home folder),
 * looking at each directory, its `stx-workforce/` child, and every direct child
 * for a workspaces.json. Also checks ~/stx-workforce. Returns every candidate
 * found, best first: valid, lists the start dir, has workforceBaseFolder, newest.
 */
export function discoverCandidates(startDir: string, levels = 4): Candidate[] {
  const dirs: string[] = [];
  let d = path.resolve(startDir);
  for (let i = 0; i <= levels; i++) {
    dirs.push(d);
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  if (!dirs.includes(os.homedir())) dirs.push(os.homedir());

  const found = new Set<string>();
  const consider = (file: string) => {
    try {
      if (fs.statSync(file).isFile()) found.add(fs.realpathSync(file));
    } catch {
      /* not there */
    }
  };
  consider(path.join(os.homedir(), 'stx-workforce', CONFIG_FILE));
  for (const dir of dirs) {
    consider(path.join(dir, CONFIG_FILE));
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      consider(path.join(dir, e.name, CONFIG_FILE));
    }
  }

  const score = (c: Candidate) => (c.valid ? 100 : 0) + (c.listsStartDir ? 10 : 0) + (c.hasBaseFolder ? 1 : 0);
  return [...found]
    .map(f => inspectCandidate(f, startDir))
    .sort((a, b) => score(b) - score(a) || (b.modified ?? '').localeCompare(a.modified ?? ''));
}

export function inspectHome(p: string, startDir: string): Candidate {
  return inspectCandidate(path.join(normaliseHome(p), CONFIG_FILE), startDir);
}
