#!/usr/bin/env node

/**
 * stx-connect-workforce — point stx-skills at the stx-workforce folder.
 *
 * Writes `workforceHome` into the per-user settings file
 * (~/.claude/stx-skill-settings.json). That folder holds workspaces.json and
 * workspaces-stat.jsonl — the persistent usage store /stx-report reads.
 *
 *   stx-connect-workforce                discover: walk up from cwd, connect if exactly one candidate
 *   stx-connect-workforce <path>         connect to this folder (or its workspaces.json)
 *   stx-connect-workforce --show         print and check the current setting
 *   stx-connect-workforce --clear        remove the setting
 *
 * Exit codes: 0 ok · 1 error · 2 nothing found · 3 several candidates (pass a path)
 */

import { getWorkforceHome, userSettingsPath, WORKFORCE_HOME_KEY, writeUserSetting } from '../lib/settings';
import { formatTokens, syncStat } from '../lib/usage';
import { Candidate, discoverCandidates, inspectHome, loadWorkforce } from '../lib/workforce';

const Colors = { reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m' };
const c = {
  error: (s: string) => `${Colors.red}${s}${Colors.reset}`,
  success: (s: string) => `${Colors.green}${s}${Colors.reset}`,
  warn: (s: string) => `${Colors.yellow}${s}${Colors.reset}`,
  info: (s: string) => `${Colors.cyan}${s}${Colors.reset}`,
  bold: (s: string) => `${Colors.bold}${s}${Colors.reset}`,
  dim: (s: string) => `${Colors.dim}${s}${Colors.reset}`,
};

interface Options {
  path: string | null;
  show: boolean;
  clear: boolean;
  json: boolean;
  sync: boolean;
  levels: number;
  help: boolean;
}

function parseArgs(args: string[]): Options {
  const o: Options = { path: null, show: false, clear: false, json: false, sync: true, levels: 4, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--show') o.show = true;
    else if (a === '--clear') o.clear = true;
    else if (a === '--json') o.json = true;
    else if (a === '--no-sync') o.sync = false;
    else if (a === '--levels') o.levels = Math.max(0, parseInt(args[++i] ?? '4', 10) || 0);
    else if (a === '--path') o.path = args[++i] ?? null;
    else if (!a.startsWith('-') && !o.path) o.path = a;
  }
  return o;
}

function showHelp(): void {
  console.log(`
${c.bold('stx-connect-workforce')} — connect stx-skills to an stx-workforce folder

${c.bold('USAGE')}
  stx-connect-workforce                 Walk up from the current folder and connect if exactly one is found
  stx-connect-workforce <path>          Connect to this stx-workforce folder (or its workspaces.json)
  stx-connect-workforce --show          Print the current workforceHome and check it
  stx-connect-workforce --clear         Remove workforceHome

${c.bold('OPTIONS')}
  --levels <n>     How many parent folders to search (default 4; the home folder is always searched)
  --no-sync        Don't backfill workspaces-stat.jsonl after connecting
  --json           Machine-readable output
  -h, --help       Show this help

Writes ${WORKFORCE_HOME_KEY} into ${userSettingsPath()}.
Exit codes: 0 ok · 1 error · 2 nothing found · 3 several candidates (pass a path).
`);
}

function describe(cand: Candidate): string {
  const bits = [
    cand.listsStartDir ? `lists this folder as "${cand.listsStartDir}"` : 'does not list this folder',
    `${cand.workspaceCount} workspaces`,
    cand.hasBaseFolder ? 'has workforceBaseFolder' : 'no workforceBaseFolder',
    cand.isGitCheckout ? 'git checkout' : 'not a git checkout',
    cand.modified ? `modified ${cand.modified.slice(0, 16).replace('T', ' ')}` : '',
  ].filter(Boolean);
  return bits.join(' · ');
}

function out(json: boolean, payload: Record<string, unknown>, text: () => void): void {
  if (json) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  else text();
}

function connect(home: string, o: Options): number {
  const cand = inspectHome(home, process.cwd());
  if (!cand.valid) {
    out(o.json, { status: 'invalid', home: cand.home, error: cand.error }, () =>
      console.log(c.error(`✗ ${cand.home} is not an stx-workforce folder: ${cand.error}`)),
    );
    return 1;
  }
  const file = writeUserSetting(WORKFORCE_HOME_KEY, cand.home);
  let sync: { added: number; statPath: string } | null = null;
  let syncError: string | null = null;
  if (o.sync) {
    try {
      sync = syncStat(loadWorkforce(cand.home));
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
    }
  }
  out(o.json, { status: 'connected', workforceHome: cand.home, settings: file, candidate: cand, sync, syncError }, () => {
    console.log(c.success(`✓ Connected: ${WORKFORCE_HOME_KEY} = ${cand.home}`));
    console.log(c.dim(`  ${describe(cand)}`));
    console.log(c.dim(`  saved in ${file}`));
    if (sync) console.log(c.dim(`  workspaces-stat.jsonl: +${sync.added} requests backfilled from transcripts → ${sync.statPath}`));
    if (syncError) console.log(c.warn(`  ⚠ backfill skipped: ${syncError}`));
    if (!cand.listsStartDir) console.log(c.warn(`  ⚠ no workspace in it covers ${process.cwd()} — usage here will be unattributed`));
  });
  return 0;
}

function main(): number {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    showHelp();
    return 0;
  }

  if (o.clear) {
    const file = writeUserSetting(WORKFORCE_HOME_KEY, undefined);
    out(o.json, { status: 'cleared', settings: file }, () => console.log(c.success(`✓ Removed ${WORKFORCE_HOME_KEY} from ${file}`)));
    return 0;
  }

  if (o.show) {
    const home = getWorkforceHome();
    if (!home) {
      out(o.json, { status: 'not-connected', settings: userSettingsPath() }, () =>
        console.log(c.warn(`Not connected — ${WORKFORCE_HOME_KEY} is not set in ${userSettingsPath()}`)),
      );
      return 2;
    }
    const cand = inspectHome(home, process.cwd());
    out(o.json, { status: cand.valid ? 'connected' : 'invalid', workforceHome: home, candidate: cand }, () => {
      console.log(`${WORKFORCE_HOME_KEY} = ${c.info(home)}`);
      console.log(cand.valid ? c.dim(`  ${describe(cand)}`) : c.error(`  ✗ ${cand.error}`));
    });
    return cand.valid ? 0 : 1;
  }

  if (o.path) return connect(o.path, o);

  const candidates = discoverCandidates(process.cwd(), o.levels).filter(x => x.valid);
  if (candidates.length === 0) {
    out(o.json, { status: 'not-found', searchedFrom: process.cwd(), levels: o.levels }, () => {
      console.log(c.warn(`No stx-workforce workspaces.json found within ${o.levels} folders above ${process.cwd()} (or ~/stx-workforce).`));
      console.log(`Pass the folder explicitly: ${c.bold('stx-connect-workforce <path-to-stx-workforce>')}`);
    });
    return 2;
  }
  if (candidates.length > 1) {
    out(o.json, { status: 'ambiguous', candidates }, () => {
      console.log(c.warn(`Found ${candidates.length} stx-workforce configs — pick one and pass its folder:`));
      for (const cand of candidates) {
        console.log(`  ${c.bold(cand.home)}`);
        console.log(c.dim(`    ${describe(cand)}`));
      }
      console.log(`\n  ${c.bold('stx-connect-workforce <path>')}`);
    });
    return 3;
  }
  return connect(candidates[0].home, o);
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(c.error(`Error: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
}
