import { Module } from '@nestjs/common';
import { AgentPersonalityStore } from '../agents/agent-personality.store';
import { AgentsModule } from '../agents/agents.module';
import { DatabasesModule } from '../databases/databases.module';
import { PacksModule } from '../packs/packs.module';
import { RecordsModule } from '../records/records.module';
import { AgentHireController } from './agent-hire.controller';
import { AgentHireService } from './agent-hire.service';

/**
 * ticket #1526 - "Hire an agent": the candidates list and hiring. Its own module because it needs AgentsModule AND PacksModule, and
 * PacksModule already imports AgentsModule (a candidate that comes from a pack cannot live inside AgentsModule without a cycle).
 */
@Module({
  imports: [AgentsModule, PacksModule, DatabasesModule, RecordsModule],
  controllers: [AgentHireController],
  providers: [AgentHireService, AgentPersonalityStore],
})
export class AgentHireModule {}
