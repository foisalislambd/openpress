import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CapabilitiesModule } from '../auth/capabilities.module';
import { SettingsModule } from '../settings/settings.module';
import { BackupService } from './backup.service';
import { MaintenanceMiddleware } from './maintenance.middleware';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';

@Module({
  imports: [AuthModule, CapabilitiesModule, SettingsModule],
  controllers: [OpsController],
  providers: [OpsService, BackupService, MaintenanceMiddleware],
  exports: [OpsService, BackupService],
})
export class OpsModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(MaintenanceMiddleware).forRoutes('*');
  }
}
