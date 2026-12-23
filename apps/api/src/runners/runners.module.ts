import { Global, Module } from '@nestjs/common';
import { AgentContractStore } from '../agents/agent-contract.store';
import { AgentPersonalityStore } from '../agents/agent-personality.store';
import { AgentScopeService } from '../agents/agent-scope';
import { RecordsModule } from '../records/records.module';
import { AgentWakesController } from './agent-wakes.controller';
import { AgentWakesService } from './agent-wakes.service';
import { RunStepsService } from './run-steps.service';
import { AgentCatchUpService } from './agent-catch-up.service';
import { AgentBudgetService } from './agent-budget.service';
import { AgentUsageController } from './agent-usage.controller';
import { AgentUsageService } from './agent-usage.service';
import { SkillsModule } from '../skills/skills.module';
import { RunnerApiController } from './runner-api.controller';
import { RunnerAuthGuard } from './runner-auth.guard';
import { RunnerSweeperService } from './runner-sweeper.service';
import { RunnersController } from './runners.controller';
import { RunnersService } from './runners.service';

/**
 * #1131 / ADR-0021 — the StoryOS Runner: pairing, the runner token, heartbeat, offline detection, owner-only list and remove, and
 * the agent→Runner assignment. Global because the throttler (app-wide) buckets a Runner's requests by its own token.
 */
@Global()
@Module({
  imports: [RecordsModule, SkillsModule],
  controllers: [RunnersController, RunnerApiController, AgentWakesController, AgentUsageController],
  providers: [AgentScopeService, AgentPersonalityStore, AgentContractStore, RunnersService, AgentWakesService, AgentCatchUpService, RunStepsService, AgentBudgetService, AgentUsageService, RunnerAuthGuard, RunnerSweeperService],
  exports: [RunnersService, AgentWakesService, AgentBudgetService, AgentPersonalityStore, AgentContractStore],
})
export class RunnersModule {}
