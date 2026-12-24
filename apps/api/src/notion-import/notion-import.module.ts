import { Module } from '@nestjs/common';
import { AttachmentsModule } from '../attachments/attachments.module';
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
import { NotionImportService } from './notion-import.service';
import { NotionImportSource } from './notion-import-source';
import { NotionRunStore } from './notion-run-store';

/** Ticket #258 - the Notion importer, registered on the shared import shell (ticket #1503). */
@Module({
  imports: [AttachmentsModule, ConnectionsModule, DatabasesModule, DocumentsModule, FieldsModule, FilesModule, ImportsModule, MigrationFrameworkModule, RecordsModule, RelationsModule, WorkspacesModule],
  providers: [NotionRunStore, NotionImportService, NotionImportSource],
  exports: [NotionImportService],
})
export class NotionImportModule {}
