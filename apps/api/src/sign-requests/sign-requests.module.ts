import { Module } from '@nestjs/common';
import { AttachmentsModule } from '../attachments/attachments.module';
import { DocumentsModule } from '../documents/documents.module';
import { RecordsModule } from '../records/records.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { PublicSignController } from './public-sign.controller';
import { SignRequestsController } from './sign-requests.controller';
import { SignRequestsService } from './sign-requests.service';
import { SignSignerService } from './sign-signer.service';

/** Ticket #1439 - Sign requests: ask people with no account to sign a record's terms, with an emailed code and a sealed PDF. */
@Module({
  imports: [WorkspacesModule, RecordsModule, AttachmentsModule, DocumentsModule],
  controllers: [SignRequestsController, PublicSignController],
  providers: [SignRequestsService, SignSignerService],
  // GdprService erases and exports a signer's data through it.
  exports: [SignRequestsService],
})
export class SignRequestsModule {}
