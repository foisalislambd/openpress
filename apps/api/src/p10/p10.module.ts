import { ArgumentsHost, Catch, ExceptionFilter, Global, HttpException, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SettingsModule } from '../settings/settings.module';
import { JobsModule } from '../jobs/jobs.module';
import { ToolsModule } from '../tools/tools.module';
import { ObjectCacheService } from './object-cache.service';
import { P10Controller } from './p10.controller';
import { P10Service, debugLog } from './p10.service';

/**
 * Records 5xx/unexpected API errors into the debug ring buffer, then
 * rethrows through Nest's default handling by delegating to the response
 * the framework would have produced for HttpExceptions; unknown errors
 * become a generic 500 (never leaking internals).
 */
@Catch()
export class DebugLogFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();
    const request = ctx.getRequest();
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= 500) {
        debugLog.record({ level: 'error', message: exception.message, path: request?.url, status });
      }
      const body = exception.getResponse();
      response.status(status).json(
        typeof body === 'string' ? { statusCode: status, message: body } : body,
      );
      return;
    }
    debugLog.record({
      level: 'error',
      message: exception instanceof Error ? exception.message : String(exception),
      path: request?.url,
      status: 500,
    });
    response.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}

@Global()
@Module({
  imports: [SettingsModule, JobsModule, ToolsModule],
  controllers: [P10Controller],
  providers: [
    ObjectCacheService,
    P10Service,
    { provide: APP_FILTER, useClass: DebugLogFilter },
  ],
  exports: [ObjectCacheService, P10Service],
})
export class P10Module {}
