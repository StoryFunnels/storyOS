import { Module } from '@nestjs/common';
import { AttachmentsModule } from '../attachments/attachments.module';
import { CollaborationModule } from '../comments/collaboration.module';
import { ConnectionsModule } from '../connections/connections.module';
import { DatabasesModule } from '../databases/databases.module';
import { DocumentsModule } from '../documents/documents.module';
import { FieldsModule } from '../fields/fields.module';
import { FilesModule } from '../files/files.module';
import { ImportsModule } from '../imports/imports.module';
import { MigrationFrameworkModule } from '../migration-framework/migration-framework.module';
import { RecordsModule } from '../records/records.module';
import { RelationsModule } from '../relations/relations.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { ClickUpImportService } from './clickup-import.service';
import { ClickUpImportSource } from './clickup-import-source';
import { ClickUpRunStore } from './clickup-run-store';

/** Ticket #1504 - the ClickUp importer, registered on the shared import shell (ticket #1503). */
@Module({
  imports: [AttachmentsModule, CollaborationModule, ConnectionsModule, DatabasesModule, DocumentsModule, FieldsModule, FilesModule, ImportsModule, MigrationFrameworkModule, RecordsModule, RelationsModule, WorkspacesModule],
  providers: [ClickUpRunStore, ClickUpImportService, ClickUpImportSource],
  exports: [ClickUpImportService],
})
export class ClickUpImportModule {}
