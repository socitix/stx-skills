#!/usr/bin/env node

/**
 * stx-report — Claude token usage for the day, across every workspace.
 *
 * Connected (workforceHome set by /stx-connect-workforce): syncs Claude Code's
 * transcripts into <workforceHome>/workspaces-stat.jsonl, then reports from it,
 * grouped by workspace → pane / worktree.
 * Not connected: reports straight from the transcripts (grouped by repo) and
 * says how to connect.
 *
 *   stx-report                    today
 *   stx-report --date 2026-12-16  one day
 *   stx-report --days 7           the last 7 days, today included
 *   stx-report --json             machine-readable
 *   stx-report --no-sync          read workspaces-stat.jsonl without syncing first
 */

import * as os from 'os';
import {
  addCounts,
  formatTokens,
  loadUsage,
  localDay,
  StatLine,
  TokenCounts,
  totalOf,
  zeroCounts,
} from '../lib/usage';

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
  date: string | null;
  days: number;
  json: boolean;
  sync: boolean;
  help: boolean;
}

function parseArgs(args: string[]): Options {
  const o: Options = { date: null, days: 1, json: false, sync: true, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--json') o.json = true;
    else if (a === '--no-sync') o.sync = false;
    else if (a === '--date') o.date = args[++i] ?? null;
    else if (a === '--days') o.days = Math.max(1, parseInt(args[++i] ?? '1', 10) || 1);
  }
  return o;
}

function showHelp(): void {
  console.log(`
${c.bold('stx-report')} — Claude token usage for the day

${c.bold('USAGE')}
  stx-report                    Today
  stx-report --date YYYY-MM-DD  One day (local time)
  stx-report --days <n>         The last n days, ending today (or --date)
  stx-report --json             Machine-readable output
  stx-report --no-sync          Don't sync transcripts into workspaces-stat.jsonl first
  -h, --help                    Show this help

Needs /stx-connect-workforce for workspace grouping and history beyond Claude Code's
30-day transcript retention; without it, it reads the transcripts and groups by repo.
`);
}

// -----------------------------------------------------------------------------
// Aggregation
// -----------------------------------------------------------------------------

type Bucket = TokenCounts & { total: number; requests: number; subagent_requests: number };

function bucket(): Bucket {
  return { ...zeroCounts(), total: 0, requests: 0, subagent_requests: 0 };
}

function add(b: Bucket, r: StatLine): void {
  addCounts(b, r);
  b.total += totalOf(r);
  b.requests++;
  if (r.agent_id) b.subagent_requests++;
}

interface Group {
  key: string;
  label: string;
  totals: Bucket;
  children: Map<string, { label: string; totals: Bucket }>;
}

function shortPath(p: string): string {
  const home = os.homedir();
  return p === home ? '~' : p.startsWith(home + '/') ? '~' + p.slice(home.length) : p || '(unknown folder)';
}

function groupRows(rows: StatLine[], connected: boolean): Group[] {
  const groups = new Map<string, Group>();
  for (const r of rows) {
    let key: string;
    let label: string;
    if (connected && r.workspace_id) {
      key = `ws:${r.workspace_id}`;
      label = r.workspace && r.workspace !== r.workspace_id ? `${r.workspace_id}  ${r.workspace}` : r.workspace_id;
    } else {
      key = `repo:${r.repo}`;
      label = connected ? `(no workspace)  ${shortPath(r.repo)}` : shortPath(r.repo);
    }
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, label, totals: bucket(), children: new Map() }));
    add(g.totals, r);

    const childKey = r.pane ? `pane ${r.pane}` : r.worktree ? `worktree ${r.worktree}` : connected && r.workspace_id ? 'main checkout' : '';
    const childLabel = r.pane && r.worktree ? `pane ${r.pane} · worktree ${r.worktree}` : childKey;
    const ck = r.pane && r.worktree ? childLabel : childKey;
    if (ck) {
      let ch = g.children.get(ck);
      if (!ch) g.children.set(ck, (ch = { label: childLabel, totals: bucket() }));
      add(ch.totals, r);
    }
  }
  return [...groups.values()].sort((a, b) => b.totals.total - a.totals.total);
}

function pct(n: number, of: number): string {
  return of ? `${Math.round((n / of) * 100)}%` : '—';
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------

function main(): number {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    showHelp();
    return 0;
  }
  if (o.date && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) {
    console.error(c.error(`--date must be YYYY-MM-DD (got ${o.date})`));
    return 1;
  }

  const toDay = o.date ?? localDay(new Date());
  const [y, m, d] = toDay.split('-').map(Number);
  const fromDay = localDay(new Date(y, m - 1, d - (o.days - 1)));
  const today = localDay(new Date());

  const loaded = loadUsage({ fromDay, toDay, sync: o.sync });
  const connected = loaded.source === 'workspaces-stat';
  const rows = loaded.rows;

  const total = bucket();
  const byModel = new Map<string, number>();
  const byDay = new Map<string, Bucket>();
  for (const r of rows) {
    add(total, r);
    const model = r.model ?? 'unknown';
    byModel.set(model, (byModel.get(model) ?? 0) + totalOf(r));
    let db = byDay.get(r.day);
    if (!db) byDay.set(r.day, (db = bucket()));
    add(db, r);
  }
  const groups = groupRows(rows, connected);
  const notConnected = loaded.notice === 'not-connected';
  const connectHint =
    'Run /stx-connect-workforce <path to your stx-workforce folder — the one with workspaces.json> to group by workspace and keep history in workspaces-stat.jsonl.';

  if (o.json) {
    const payload = {
      range: { from: fromDay, to: toDay },
      source: loaded.source,
      workforceHome: loaded.workforce?.home ?? null,
      sync: loaded.sync,
      notice: notConnected ? 'not-connected' : loaded.notice,
      hint: notConnected ? connectHint : undefined,
      total,
      by_model: Object.fromEntries([...byModel.entries()].sort((a, b) => b[1] - a[1])),
      by_day: Object.fromEntries([...byDay.entries()].sort()),
      groups: groups.map(g => ({
        key: g.key,
        label: g.label,
        totals: g.totals,
        children: [...g.children.entries()].map(([k, v]) => ({ key: k, label: v.label, totals: v.totals })),
      })),
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return 0;
  }

  const rangeLabel = fromDay === toDay ? `${toDay}${toDay === today ? ' (today)' : ''}` : `${fromDay} → ${toDay}`;
  console.log('');
  console.log(c.bold(`📊 Claude token usage — ${rangeLabel}`));
  if (connected) {
    const sync = loaded.sync ? ` · synced +${loaded.sync.added} requests` : ' · not synced (--no-sync)';
    console.log(c.dim(`   source: ${shortPath(loaded.workforce!.statPath)}${sync}`));
  } else {
    console.log(c.dim('   source: Claude Code transcripts (not saved; last ~30 days only)'));
  }
  if (loaded.notice && !notConnected) console.log(c.warn(`   ⚠ ${loaded.notice}`));
  console.log('');

  if (total.requests === 0) {
    console.log('   No Claude usage recorded for this range.');
  } else {
    console.log(
      `   ${c.bold('Total')}  ${c.bold(formatTokens(total.total))} tokens · ${total.requests.toLocaleString()} requests · ` +
        `${pct(total.subagent_requests, total.requests)} by subagents`,
    );
    console.log(
      c.dim(
        `          input ${formatTokens(total.input)} · cache write ${formatTokens(total.cache_write)} · ` +
          `cache read ${formatTokens(total.cache_read)} (${pct(total.cache_read, total.total)}) · output ${formatTokens(total.output)}`,
      ),
    );

    if (byDay.size > 1) {
      console.log('\n' + c.bold('   By day'));
      for (const [day, b] of [...byDay.entries()].sort()) {
        console.log(`     ${day}   ${formatTokens(b.total).padStart(9)}   out ${formatTokens(b.output).padStart(8)}   ${b.requests} req`);
      }
    }

    console.log('\n' + c.bold('   By model'));
    for (const [model, n] of [...byModel.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`     ${model.padEnd(28)} ${formatTokens(n).padStart(9)}  ${pct(n, total.total).padStart(4)}`);
    }

    console.log('\n' + c.bold(connected ? '   By workspace' : '   By repo'));
    for (const g of groups) {
      console.log(
        `     ${g.label.padEnd(40)} ${formatTokens(g.totals.total).padStart(9)}  ${pct(g.totals.total, total.total).padStart(4)}` +
          c.dim(`   out ${formatTokens(g.totals.output)} · ${g.totals.requests} req`),
      );
      const kids = [...g.children.values()].sort((a, b) => b.totals.total - a.totals.total);
      for (const k of kids.slice(0, 6)) {
        console.log(c.dim(`        ${k.label.padEnd(37)} ${formatTokens(k.totals.total).padStart(9)}`));
      }
      if (kids.length > 6) console.log(c.dim(`        … ${kids.length - 6} more`));
    }
  }

  if (notConnected) {
    console.log('');
    console.log(c.warn('   ⚠ Not connected to stx-workforce.'));
    console.log(`     ${connectHint}`);
  }
  console.log('');
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(c.error(`Error: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
}
