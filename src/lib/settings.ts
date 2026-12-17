/**
 * Per-user stx-skills settings.
 *
 * Lives at ~/.claude/stx-skill-settings.json — one file per user per host, never
 * inside a repo. It holds values that are specific to this machine (paths), so
 * they must not be committed: the project-level `.claude/stx-skill-settings.json`
 * stays the place for team-shared defaults.
 *
 * Keys today:
 *   workforceHome   absolute path of the stx-workforce folder (the one holding
 *                   workspaces.json, workspaces-stat.jsonl and the `cos` toolbox).
 *                   Written by /stx-connect-workforce; read by /stx-report,
 *                   /stx-worktree-report and /stx-pr-merge.
 *
 * Override the location with STX_SKILL_SETTINGS (used by tests).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const WORKFORCE_HOME_KEY = 'workforceHome';

export type UserSettings = Record<string, unknown>;

export function userSettingsPath(): string {
  return process.env.STX_SKILL_SETTINGS || path.join(os.homedir(), '.claude', 'stx-skill-settings.json');
}

/** Expand a leading `~` and make the path absolute. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

/** Read the per-user settings. A missing or unreadable file is an empty object. */
export function readUserSettings(): UserSettings {
  try {
    const parsed = JSON.parse(fs.readFileSync(userSettingsPath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as UserSettings) : {};
  } catch {
    return {};
  }
}

/** Set (or, with `undefined`, remove) one key, keeping every other key as it was. */
export function writeUserSetting(key: string, value: unknown): string {
  const file = userSettingsPath();
  const settings = readUserSettings();
  if (value === undefined) delete settings[key];
  else settings[key] = value;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** The configured stx-workforce folder, or null when not connected. */
export function getWorkforceHome(): string | null {
  const v = readUserSettings()[WORKFORCE_HOME_KEY];
  return typeof v === 'string' && v.trim() ? expandHome(v.trim()) : null;
}
