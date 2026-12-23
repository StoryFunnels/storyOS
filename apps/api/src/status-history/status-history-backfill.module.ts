import { Module } from '@nestjs/common';
import { StatusHistoryBackfillService } from './backfill-runner';

/**
 * Ticket #1521: the automatic status-history backfill and the "has it finished" question the two purges and the admin overview ask.
 * A module of its own, with no imports (the database comes from the global DbModule), so the modules that need the answer import this
 * one edge and nothing else, and no module cycle can form around it.
 */
@Module({ providers: [StatusHistoryBackfillService], exports: [StatusHistoryBackfillService] })
export class StatusHistoryBackfillModule {}
