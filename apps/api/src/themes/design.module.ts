import { Module } from '@nestjs/common';
import { ExtensionsModule } from '../extensions/extensions.module';
import { SettingsModule } from '../settings/settings.module';
import { DesignController, FontsController } from './design.controller';
import { DesignService } from './design.service';
import { FontsService } from './fonts.service';

@Module({
  imports: [SettingsModule, ExtensionsModule],
  controllers: [DesignController, FontsController],
  providers: [DesignService, FontsService],
  exports: [DesignService, FontsService],
})
export class DesignModule {}
