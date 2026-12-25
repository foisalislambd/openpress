import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ContentService } from './content.service';

/**
 * Fallback publisher. The cron event openpress.publish_due is the primary
 * path; publishDue itself is an atomic UPDATE, so overlap is harmless, but
 * failures must be visible and ticks must not pile up.
 */
@Injectable()
export class PublishScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('PublishScheduler');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private content: ContentService) {}

  onModuleInit() {
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
    this.timer.unref?.();
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.content.publishDue();
    } catch (error) {
      this.logger.error(`publishDue failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
