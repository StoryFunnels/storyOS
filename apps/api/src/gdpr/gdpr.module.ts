import { Module } from '@nestjs/common';
import { MembersDbModule } from '../members/members-db.module';
import { TimeOffModule } from '../time-off/time-off.module';
import { GdprController, GdprSelfController } from './gdpr.controller';
import { GdprService } from './gdpr.service';

/** GDPR data-subject tooling (MN-233): export-all + erase/anonymize. */
@Module({
  imports: [MembersDbModule, TimeOffModule],
  controllers: [GdprController, GdprSelfController],
  providers: [GdprService],
})
export class GdprModule {}
