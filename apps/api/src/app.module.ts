import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { ThrottlerModule } from '@nestjs/throttler';
import { ZodValidationPipe } from 'nestjs-zod';
import { randomUUID } from 'node:crypto';
import { AppController } from './app.controller';
import { AuthModule } from './auth/auth.module';
import { MeController } from './auth/me.controller';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { requestLogRedaction } from './common/request-logging';
import { ActionGatesModule } from './action-gates/action-gates.module';
import { DatabasesModule } from './databases/databases.module';
import { FieldsModule } from './fields/fields.module';
import { RecordsModule } from './records/records.module';
import { AiFieldModule } from './records/ai-field.module';
import { RelationsModule } from './relations/relations.module';
import { PortalModule } from './portal/portal.module';
import { SignRequestsModule } from './sign-requests/sign-requests.module';
import { ViewsModule } from './views/views.module';
import { ExportModule } from './export/export.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { DocumentsModule } from './documents/documents.module';
import { CapabilitiesModule } from './capabilities/capabilities.module';
import { TokensModule } from './tokens/tokens.module';
import { CollaborationModule } from './comments/collaboration.module';
import { AttachmentsModule } from './attachments/attachments.module';
import { FilesModule } from './files/files.module';
import { UsersModule } from './users/users.module';
import { SearchModule } from './search/search.module';
import { MyWorkDigestModule } from './my-work-digest/my-work-digest.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ImportModule } from './import/import.module';
import { ImportsModule } from './imports/imports.module';
import { AirtableImportModule } from './airtable-import/airtable-import.module';
import { AsanaImportModule } from './asana-import/asana-import.module';
import { TrelloImportModule } from './trello-import/trello-import.module';
import { ClickUpImportModule } from './clickup-import/clickup-import.module';
import { MondayImportModule } from './monday-import/monday-import.module';
import { NotionImportModule } from './notion-import/notion-import.module';
import { CopyRecordModule } from './copy-record/copy-record.module';
import { AutomationsModule } from './automations/automations.module';
import { ConnectionsModule } from './connections/connections.module';
import { RunsModule } from './runs/runs.module';
import { SourcesModule } from './sources/sources.module';
import { EventsModule } from './events/events.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { AgentsModule } from './agents/agents.module';
import { RunnersModule } from './runners/runners.module';
import { SkillsModule } from './skills/skills.module';
import { TemplatesModule } from './templates/templates.module';
import { PacksModule } from './packs/packs.module';
import { AgentHireModule } from './agent-hire/agent-hire.module';
import { RecordTemplatesModule } from './record-templates/record-templates.module';
import { AccessModule } from './access/access.module';
import { FavoritesModule } from './favorites/favorites.module';
import { RecentOpensModule } from './recent-opens/recent-opens.module';
import { MentionsModule } from './mentions/mentions.module';
import { FormsModule } from './forms/forms.module';
import { GdprModule } from './gdpr/gdpr.module';
import { BillingModule } from './billing/billing.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { ReferralsModule } from './referrals/referrals.module';
import { AdminModule } from './admin/admin.module';
import { TimeOffModule } from './time-off/time-off.module';
import { env } from './config/env';
import { ApiThrottlerGuard } from './common/throttler.guard';
import { DbModule } from './db/db.module';
import { DocsController } from './docs/docs.controller';
import { HealthController } from './health/health.controller';
import { MailModule } from './mail/mail.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { MembersDbModule } from './members/members-db.module';
import { ValidationRulesModule } from './validation-rules/validation-rules.module';
import { CalendarSyncModule } from './calendar-sync/calendar-sync.module';
import { DeploymentModule } from './deployment/deployment.module';

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        genReqId: (req) =>
          (req.headers['x-request-id'] as string | undefined) ?? `req_${randomUUID()}`,
        level: env().LOG_LEVEL ?? (env().NODE_ENV === 'test' ? 'silent' : 'info'),
        transport:
          env().NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
        autoLogging: { ignore: (req) => req.url === '/healthz' },
        // Headers and credential-bearing URLs are redacted — see common/request-logging.ts.
        ...requestLogRedaction,
      },
    }),
    DbModule,
    DeploymentModule,
    MailModule,
    AuthModule,
    WorkspacesModule,
    MembersDbModule,
    ValidationRulesModule,
    DatabasesModule,
    FieldsModule,
    ActionGatesModule,
    RecordsModule,
    AiFieldModule,
    RelationsModule,
    PortalModule,
    SignRequestsModule,
    ViewsModule,
    ExportModule,
    WebhooksModule,
    DocumentsModule,
    CapabilitiesModule,
    TokensModule,
    CollaborationModule,
    AttachmentsModule,
    FilesModule,
    UsersModule,
    SearchModule,
    MyWorkDigestModule,
    NotificationsModule,
    ImportModule,
    ImportsModule,
    AirtableImportModule,
    AsanaImportModule,
    TrelloImportModule,
    ClickUpImportModule,
    MondayImportModule,
    NotionImportModule,
    CopyRecordModule,
    AutomationsModule,
    ConnectionsModule,
    CalendarSyncModule,
    RunsModule,
    SourcesModule,
    EventsModule,
    IntegrationsModule,
    AgentsModule,
    RunnersModule,
    SkillsModule,
    TemplatesModule,
    PacksModule,
    AgentHireModule,
    RecordTemplatesModule,
    AccessModule,
    FavoritesModule,
    RecentOpensModule,
    MentionsModule,
    FormsModule,
    GdprModule,
    BillingModule,
    AnalyticsModule,
    ReferralsModule,
    AdminModule,
    TimeOffModule,
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: env().RATE_LIMIT_PER_MINUTE }],
    }),
  ],
  controllers: [AppController, HealthController, DocsController, MeController],
  providers: [
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_GUARD, useClass: ApiThrottlerGuard },
  ],
})
export class AppModule {}
