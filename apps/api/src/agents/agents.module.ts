import { Module } from '@nestjs/common';
import { ActionGatesModule } from '../action-gates/action-gates.module';
import { AutomationsModule } from '../automations/automations.module';
import { BillingModule } from '../billing/billing.module';
import { CollaborationModule } from '../comments/collaboration.module';
import { ConnectionsModule } from '../connections/connections.module';
import { DatabasesModule } from '../databases/databases.module';
import { FieldsModule } from '../fields/fields.module';
import { MembersDbModule } from '../members/members-db.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { RecordsModule } from '../records/records.module';
import { RelationsModule } from '../relations/relations.module';
import { SkillsModule } from '../skills/skills.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AgentContractController } from './agent-contract.controller';
import { AgentContractService } from './agent-contract.service';
import { AgentCoachingController } from './agent-coaching.controller';
import { AgentCoachingService } from './agent-coaching.service';
import { AgentPersonalityController } from './agent-personality.controller';
import { AgentPersonalityService } from './agent-personality.service';
import { AgentScopeService } from './agent-scope';
import { AgentRunStopController } from './agent-run-stop.controller';
import { AgentRunStopService } from './agent-run-stop.service';
import { AgentWakeSourcesService } from './agent-wake-sources';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { ArchitectController } from './architect.controller';
import { ArchitectService } from './architect.service';
import { AgentTriggerSubscriber } from './trigger.subscriber';
import { TyronThreadsController } from './tyron/threads.controller';
import { TyronThreadsService } from './tyron/threads.service';
import { TyronService } from './tyron/tyron.service';
import { TyronSpendGuardService } from './tyron/tyron-spend-guard.service';
import { TyronChatClientResolver } from './tyron/tyron-chat-client-resolver';

/**
 * Agents + Runs + Agent Triggers system databases (MN-214a / #209 / #211,
 * ADR-0010 — the Agentic OS foundation). Provisions agents-runs-and-bindings as
 * records via the shared spaces/databases/fields/relations services and executes
 * runs (#208 manual, #212 state-change) through the records service, exactly
 * like IntegrationsModule provisions and populates its packs.
 *
 * The domain-event bus the trigger subscriber rides comes from the global
 * EventsModule, so it needs no explicit import (as in AutomationsModule).
 *
 * The approval gate (#210, ADR-0010 §4) adds no executor and no notifier of its
 * own: an approved action applies through AutomationsModule's shared action
 * service, and the owner is asked through the Inbox (#38). Staging is the only
 * new mechanism — the rest is plumbing that already exists.
 *
 * The Architect (#213/#214, ADR-0010 §6) adds no provider beyond itself and no
 * imports at all: it is a *client* of the very same services listed above —
 * "it needs no engine privilege the CRUD API does not already expose" — which is
 * why it lives here rather than in a module of its own.
 *
 * Tyron's threads (#359) live here too, and add no imports: they are two tables
 * owned entirely by their own service, scoped by `(workspace, owner)` with no
 * admin bypass (#290's rule). Kept in this module rather than a new one because
 * Tyron is an agent surface, and a separate module would imply a separate
 * permission story it must not have.
 *
 * "Delegate to agent" (#44) adds one import, `CollaborationModule`, for
 * `CommentsService` — the minimal "assign agent to record → it runs → posts
 * progress back as a comment" path, reusing the same comment-create path a
 * person's @mention goes through rather than inventing a second write path.
 *
 * #352 (Tyron: bring your own AI key) adds `ConnectionsModule` for
 * `TyronChatClientResolver` to look up a workspace's own `openai` connection
 * — the SAME credential registry every other provider already lives in,
 * not a second one Tyron manages for itself.
 */
@Module({
  imports: [
    ActionGatesModule,
    AutomationsModule,
    BillingModule,
    CollaborationModule,
    ConnectionsModule,
    DatabasesModule,
    FieldsModule,
    MembersDbModule,
    NotificationsModule,
    RecordsModule,
    RelationsModule,
    SkillsModule,
    WorkspacesModule,
  ],
  controllers: [AgentsController, AgentPersonalityController, AgentCoachingController, AgentContractController, AgentRunStopController, ArchitectController, TyronThreadsController],
  providers: [
    AgentsService,
    AgentPersonalityService,
    AgentCoachingService,
    AgentContractService,
    AgentScopeService,
    AgentWakeSourcesService,
    AgentRunStopService,
    ArchitectService,
    AgentTriggerSubscriber,
    TyronThreadsService,
    TyronService,
    TyronSpendGuardService,
    TyronChatClientResolver,
  ],
  exports: [AgentsService, AgentScopeService, ArchitectService, TyronThreadsService, TyronService, TyronSpendGuardService],
})
export class AgentsModule {}
