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
import { AsanaImportService } from './asana-import.service';
import { AsanaImportSource } from './asana-import-source';
import { AsanaRunStore } from './asana-run-store';

/** Ticket #1505 - the Asana importer, registered on the shared import shell (ticket #1503). */
@Module({
  imports: [AttachmentsModule, CollaborationModule, ConnectionsModule, DatabasesModule, DocumentsModule, FieldsModule, FilesModule, ImportsModule, MigrationFrameworkModule, RecordsModule, RelationsModule, WorkspacesModule],
  providers: [AsanaRunStore, AsanaImportService, AsanaImportSource],
  exports: [AsanaImportService],
})
export class AsanaImportModule {}
