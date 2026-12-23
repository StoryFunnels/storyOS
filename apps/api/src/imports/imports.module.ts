import { Module } from '@nestjs/common';
import { ImportSourceRegistry } from './import-source';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';

/** Ticket #1503 — the one set of import routes, and the registry a source plugs into (import `ImportsModule`, inject `ImportSourceRegistry`, `register` in `onModuleInit`). */
@Module({
  controllers: [ImportsController],
  providers: [ImportSourceRegistry, ImportsService],
  exports: [ImportSourceRegistry],
})
export class ImportsModule {}
