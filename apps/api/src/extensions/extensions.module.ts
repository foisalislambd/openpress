import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WidgetsModule } from '../widgets/widgets.module';
import { CronModule } from '../cron/cron.module';
import {
  InstalledThemesController,
  PluginsController,
} from './extensions.controller';
import { PluginsService } from './plugins.service';
import { InstalledThemesService } from './themes.service';
import { SiteEditorController } from './site-editor.controller';
import { SiteEditorService } from './site-editor.service';
import { DirectoryService } from './directory.service';

@Module({
  imports: [AuthModule, WidgetsModule, CronModule],
  controllers: [PluginsController, InstalledThemesController, SiteEditorController],
  providers: [PluginsService, InstalledThemesService, DirectoryService, SiteEditorService],
  exports: [InstalledThemesService, PluginsService, DirectoryService, SiteEditorService],
})
export class ExtensionsModule {}
