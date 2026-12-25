import { Module } from '@nestjs/common';
import { MenusModule } from '../menus/menus.module';
import { WidgetsModule } from '../widgets/widgets.module';
import { CronModule } from '../cron/cron.module';
import { ChangesetsService } from './changesets.service';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

@Module({
  imports: [MenusModule, WidgetsModule, CronModule],
  controllers: [SettingsController],
  providers: [SettingsService, ChangesetsService],
  exports: [SettingsService, ChangesetsService],
})
export class SettingsModule {}
