import { Module } from '@nestjs/common';
import { CollaborationModule } from '../comments/collaboration.module';
import { DatabasesModule } from '../databases/databases.module';
import { DocumentsModule } from '../documents/documents.module';
import { FieldsModule } from '../fields/fields.module';
import { FilesModule } from '../files/files.module';
import { RecordsModule } from '../records/records.module';
import { RelationsModule } from '../relations/relations.module';
import { SourcesModule } from '../sources/sources.module';
import { UsersModule } from '../users/users.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { ImportsModule } from '../imports/imports.module';
import { LinearImportSource } from './linear-import-source';
import { MigrationFrameworkModule } from '../migration-framework/migration-framework.module';
import { ConnectionsModule } from '../connections/connections.module';
import { GithubAppService } from './github-app.service';
import { GithubService } from './github.service';
import { GithubReviewsService } from './github-reviews.service';
import { GithubWebhookService } from './github-webhook.service';
import {
  GithubOAuthController,
  GithubReviewSettingsController,
  GithubReviewsController,
  GithubWebhookController,
  IntegrationsController,
  IntegrationsDirectoryController,
  LinearIntegrationsController,
  LinearOwnershipController,
  ShopifyIntegrationsController,
  SlackIntegrationsController,
} from './integrations.controller';
import { LinearService } from './linear.service';
import { LinearAttachmentsService } from './linear-attachments.service';
import { LinearImageCopyService } from './linear-image-copy.service';
import { LinearWriteBackService } from './linear-write-back.service';
import { LinearStatusWriteBackService } from './linear-status-write-back.service';
import { SlackService } from './slack.service';
import { SlackEventsController } from './slack-events.controller';
import { SlackEventsService } from './slack-events.service';
import { SlackApiClient, SLACK_INSTALLATION_PROVIDER, WorkspaceSettingsInstallationProvider } from './slack-installations';
import { SlackUnfurlService } from './slack-unfurl.service';
import { StripeIntegrationsController } from './stripe-integrations.controller';
import { StripeLinksService } from './stripe-links.service';
import { StripeSetupService } from './stripe-setup.service';
import { ShopifyCatalogueService } from './shopify-catalogue.service';
import { ShopifyCatalogueSubscriber } from './shopify-catalogue.subscriber';
import { LinearDuplicateStateSubscriber } from './linear-duplicate-state';
import { ShopifyWebhookController } from './shopify-webhook.controller';
import { SettingsSecretsBackfillSubscriber } from './settings-secrets-backfill.subscriber';

@Module({
  imports: [
    DatabasesModule,
    DocumentsModule,
    FieldsModule,
    FilesModule,
    RecordsModule,
    RelationsModule,
    UsersModule,
    WorkspacesModule,
    MigrationFrameworkModule,
    ImportsModule,
    ConnectionsModule,
    SourcesModule,
    CollaborationModule,
  ],
  controllers: [
    IntegrationsDirectoryController,
    IntegrationsController,
    GithubReviewsController,
    GithubReviewSettingsController,
    GithubWebhookController,
    GithubOAuthController,
    LinearIntegrationsController,
    LinearOwnershipController,
    SlackIntegrationsController,
    SlackEventsController,
    ShopifyIntegrationsController,
    StripeIntegrationsController,
    ShopifyWebhookController,
  ],
  providers: [
    LinearImportSource,
    GithubAppService,
    GithubService,
    GithubReviewsService,
    GithubWebhookService,
    LinearService,
    LinearAttachmentsService,
    LinearImageCopyService,
    LinearWriteBackService,
    LinearStatusWriteBackService,
    SlackService,
    SlackApiClient,
    // Ticket #1379: the one line ticket #1378 changes, to read installations from its own table instead of the saved bot token.
    { provide: SLACK_INSTALLATION_PROVIDER, useClass: WorkspaceSettingsInstallationProvider },
    SlackUnfurlService,
    SlackEventsService,
    SettingsSecretsBackfillSubscriber,
    ShopifyCatalogueService,
    ShopifyCatalogueSubscriber,
    StripeSetupService,
    StripeLinksService,
    LinearDuplicateStateSubscriber,
  ],
  exports: [
    GithubAppService,
    GithubService,
    GithubReviewsService,
    GithubWebhookService,
    LinearService,
    LinearImageCopyService, // ticket #1478: the import (part 2) reuses its copy step
    SlackService,
    ShopifyCatalogueService,
  ],
})
export class IntegrationsModule {}
