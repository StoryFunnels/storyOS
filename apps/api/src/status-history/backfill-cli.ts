/**
 * Ticket #1511 — runs the status-history backfill (backfill.ts) against whatever DATABASE_URL names, and says which one first.
 *
 * Ticket #1521: the server now runs the backfill BY ITSELF after an upgrade (backfill-runner.ts), so this command is only for an operator
 * who wants a dry run or a manual re-run. It is the COMPILED file and runs wherever `dist` does, the production image included, with
 * the server's own environment (it needs the same DATABASE_URL etc. the API has):
 *
 *     node dist/status-history/backfill-cli.js --dry-run                   # the same batches, rolled back: counts only
 *     node dist/status-history/backfill-cli.js                             # for real
 *     node dist/status-history/backfill-cli.js --resume activity,<created_at>,<id>   # continue a stopped run
 *     docker compose exec api node dist/status-history/backfill-cli.js --dry-run     # in a deployment
 *
 * In a checkout: `pnpm --filter @storyos/api status-history:backfill:dev -- <flags>` builds first (the plain script needs `dist`).
 * It does not read or write the automatic run's saved position or its finished mark.
 *
 * Safe to run any number of times and to stop at any point (Ctrl-C): a second run adds nothing that exists. Prints counts and the
 * resume cursor, never a row. Flags: --batch-size N (default 5000), --pause-ms N (default 100, between batches).
 */
// #658: MUST be the first import — without it apps/api/.env is never read and DATABASE_URL silently falls back to the shared dev database.
import '../config/load-env';
import { env } from '../config/env';
import { createDb } from '../db/client';
import { backfillStatusHistory, type BackfillCursor, type BackfillPhase } from './backfill';

function describeTarget(connectionString: string): string {
  try {
    const u = new URL(connectionString);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseResume(raw: string | undefined): BackfillCursor | undefined {
  if (!raw) return undefined;
  const [phase, at, id] = raw.split(',');
  if ((phase !== 'activity' && phase !== 'field_changes') || !at || !id) throw new Error('--resume expects <activity|field_changes>,<created_at>,<id>');
  return { phase: phase as BackfillPhase, at, id };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const target = describeTarget(env().DATABASE_URL);
  const { db, pool } = createDb(env().DATABASE_URL);
  console.log(`status-history backfill (${dryRun ? 'DRY RUN, nothing is written' : 'writing'}) on ${target}`);
  try {
    const result = await backfillStatusHistory(db, {
      dryRun,
      batchSize: flag('--batch-size') ? Number(flag('--batch-size')) : undefined,
      pauseMs: flag('--pause-ms') !== undefined ? Number(flag('--pause-ms')) : 100,
      from: parseResume(flag('--resume')),
      onBatch: (p) => {
        if (p.batch % 10 === 0 || p.cursor.phase === 'done') {
          console.log(`  batch ${p.batch}: matched ${p.matched}, ${dryRun ? 'would write' : 'written'} ${p.inserted}, unusable ${p.skippedUnusable}, already present ${p.alreadyPresent}, not placed ${p.notPlaced}, extra fields ${p.extraFields}; resume with --resume ${p.cursor.phase},${p.cursor.at},${p.cursor.id}`);
        }
      },
    });
    console.log(
      `${result.cursor.phase === 'done' ? 'DONE' : 'STOPPED'}: ${result.batches} batches, matched ${result.matched}, ${dryRun ? 'would write' : 'written'} ${result.inserted}, unusable ${result.skippedUnusable}, already present ${result.alreadyPresent}, not placed ${result.notPlaced}, extra fields ${result.extraFields}`,
    );
    for (const phase of ['activity', 'field_changes'] as const) {
      const c = result.phases[phase];
      console.log(`  ${phase}: matched ${c.matched} (+ ${c.extraFields} extra fields) = written ${c.written} + already present ${c.alreadyPresent} + unusable ${c.unusable} + not placed ${c.notPlaced}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
