import { Module } from '@nestjs/common';
import { DatabasesModule } from '../databases/databases.module';
import { FieldsModule } from '../fields/fields.module';
import { MembersDbModule } from '../members/members-db.module';
import { RecordsModule } from '../records/records.module';
import { RelationsModule } from '../relations/relations.module';
import { ViewsModule } from '../views/views.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { SlackService } from '../integrations/slack.service';
import { TimeOffApprovalsNotifier } from './time-off-approvals-notifier';
import { TimeOffReminderService } from './time-off-reminder.service';
import { TimeOffController } from './time-off.controller';
import { TimeOffFeedController, TimeOffPublicFeedController } from './time-off-feed.controller';
import { TimeOffFeedService } from './time-off-feed.service';
import { TimeOffWhosOutService } from './time-off-whos-out.service';
import { TimeOffDbService } from './time-off-db.service';
import { TimeOffProjectionSubscriber } from './time-off-projection.subscriber';
import { TimeOffService } from './time-off.service';
import { TimeOffTermsService } from './time-off-terms.service';

/** Time off (ticket #1403): the team calendar, off until the workspace's admin turns it on (`workspaces.settings.time_off`). */
@Module({
  imports: [WorkspacesModule, DatabasesModule, FieldsModule, RecordsModule, RelationsModule, ViewsModule, MembersDbModule],
  controllers: [TimeOffController, TimeOffFeedController, TimeOffPublicFeedController],
  providers: [TimeOffService, TimeOffApprovalsNotifier, TimeOffReminderService, TimeOffTermsService, TimeOffDbService, TimeOffProjectionSubscriber, TimeOffFeedService, TimeOffWhosOutService, SlackService],
  // Ticket #1421 — the global erasure (GdprService) runs the projection for every workspace the person leaves.
  exports: [TimeOffProjectionSubscriber],
})
export class TimeOffModule {}
