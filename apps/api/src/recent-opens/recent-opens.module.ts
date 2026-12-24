import { Module } from '@nestjs/common';
import { RecordsModule } from '../records/records.module';
import { RecentOpensController } from './recent-opens.controller';
import { RecentOpensService } from './recent-opens.service';

@Module({ imports: [RecordsModule], controllers: [RecentOpensController], providers: [RecentOpensService] })
export class RecentOpensModule {}
