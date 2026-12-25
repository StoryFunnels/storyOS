import { Module } from '@nestjs/common';
import { AttachmentsModule } from '../attachments/attachments.module';
import { CollaborationModule } from '../comments/collaboration.module';
import { ConnectionsModule } from '../connections/connections.module';
import { DatabasesModule } from '../databases/databases.module';
import { FieldsModule } from '../fields/fields.module';
import { FilesModule } from '../files/files.module';
import { ImportsModule } from '../imports/imports.module';
import { MigrationFrameworkModule } from '../migration-framework/migration-framework.module';
import { RecordsModule } from '../records/records.module';
import { RelationsModule } from '../relations/relations.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { MondayImportService } from './monday-import.service';
import { MondayImportSource } from './monday-import-source';
import { MondayRunStore } from './monday-run-store';

/** Ticket #1506 - the monday.com importer, registered on the shared import shell (ticket #1503). */
@Module({
  imports: [AttachmentsModule, CollaborationModule, ConnectionsModule, DatabasesModule, FieldsModule, FilesModule, ImportsModule, MigrationFrameworkModule, RecordsModule, RelationsModule, WorkspacesModule],
  providers: [MondayRunStore, MondayImportService, MondayImportSource],
  exports: [MondayImportService],
})
export class MondayImportModule {}
