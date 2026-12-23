import { Module } from '@nestjs/common';
import { AttachmentsModule } from '../attachments/attachments.module';
import { ConnectionsModule } from '../connections/connections.module';
import { DatabasesModule } from '../databases/databases.module';
import { FieldsModule } from '../fields/fields.module';
import { FilesModule } from '../files/files.module';
import { ImportsModule } from '../imports/imports.module';
import { MigrationFrameworkModule } from '../migration-framework/migration-framework.module';
import { RecordsModule } from '../records/records.module';
import { RelationsModule } from '../relations/relations.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AirtableImportService } from './airtable-import.service';
import { AirtableImportSource } from './airtable-import-source';
import { AirtableRunStore } from './airtable-run-store';

/** Ticket #548 - the Airtable importer, registered on the shared import shell (ticket #1503). */
@Module({
  imports: [AttachmentsModule, ConnectionsModule, DatabasesModule, FieldsModule, FilesModule, ImportsModule, MigrationFrameworkModule, RecordsModule, RelationsModule, WorkspacesModule],
  providers: [AirtableRunStore, AirtableImportService, AirtableImportSource],
  exports: [AirtableImportService],
})
export class AirtableImportModule {}
