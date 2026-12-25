import { HttpException, HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';
import { HooksService } from '../hooks/hooks.service';

export interface AssistantRequest {
  prompt: string;
  context?: string;
}

export const ASSISTANT_LIMITS = {
  perMinute: 10,
  perHour: 60,
  promptChars: 4000,
  contextChars: 8000,
  fetchTimeoutMs: 15_000,
  responseBytes: 256_000,
  maxTokens: 1000,
} as const;

/**
 * In-memory per-user quota. Deliberately simple: it bounds cost/abuse on a
 * single instance; a multi-instance deployment should move this to Redis.
 */
export class AssistantQuota {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly perMinute = ASSISTANT_LIMITS.perMinute,
    private readonly perHour = ASSISTANT_LIMITS.perHour,
  ) {}

  /** Records a request; returns false when the user is over quota. */
  take(userId: string, now = Date.now()): boolean {
    const hourAgo = now - 3_600_000;
    const recent = (this.hits.get(userId) ?? []).filter((at) => at > hourAgo);
    const lastMinute = recent.filter((at) => at > now - 60_000).length;
    if (lastMinute >= this.perMinute || recent.length >= this.perHour) {
      this.hits.set(userId, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(userId, recent);
    if (this.hits.size > 10_000) {
      for (const [key, times] of this.hits) {
        if (!times.some((at) => at > hourAgo)) this.hits.delete(key);
      }
    }
    return true;
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) throw new Error('Assistant response too large');
    return text;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Assistant response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Default assistant is a stub so tests and local sites run without an API key.
 * Set AI_PROVIDER=openai and OPENAI_API_KEY to call that API. Plugins can
 * replace the result with the `assistant.complete` filter.
 */
@Injectable()
export class AssistantService implements OnModuleInit {
  private readonly quota = new AssistantQuota();

  constructor(private hooks: HooksService) {}

  onModuleInit() {
    this.hooks.addFilter('assistant.complete', (value) => this.provide(value), 1);
  }

  complete(input: AssistantRequest, userId?: string) {
    if (userId && !this.quota.take(userId)) {
      throw new HttpException(
        'Assistant quota exceeded; try again later',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return this.hooks.applyFilters('assistant.complete', {
      prompt: String(input.prompt ?? '').slice(0, ASSISTANT_LIMITS.promptChars),
      context: input.context
        ? String(input.context).slice(0, ASSISTANT_LIMITS.contextChars)
        : undefined,
    });
  }

  private async provide(value: unknown) {
    const input = (value ?? {}) as AssistantRequest;
    const prompt = String(input.prompt ?? '').slice(0, ASSISTANT_LIMITS.promptChars);
    const context = input.context
      ? String(input.context).slice(0, ASSISTANT_LIMITS.contextChars)
      : '';
    const provider = (process.env.AI_PROVIDER || 'stub').toLowerCase();
    if (provider === 'openai' && process.env.OPENAI_API_KEY) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ASSISTANT_LIMITS.fetchTimeoutMs);
      try {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: process.env.AI_MODEL || 'gpt-4o-mini',
            max_tokens: ASSISTANT_LIMITS.maxTokens,
            messages: [
              { role: 'system', content: 'You help edit an OpenPress site. Reply in plain text.' },
              { role: 'user', content: context ? `${context}\n\n${prompt}` : prompt },
            ],
          }),
        });
        if (response.ok) {
          const raw = await readCapped(response, ASSISTANT_LIMITS.responseBytes);
          const payload = JSON.parse(raw) as { choices?: { message?: { content?: string } }[] };
          const text = payload.choices?.[0]?.message?.content;
          if (text) return { provider: 'openai', text: text.slice(0, 20_000) };
        }
      } catch {
        // Timeout, oversize, or provider failure: fall back to the stub
        // answer below instead of hanging or erroring the editor.
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      provider: 'stub',
      text: prompt
        ? `Stub assistant (no paid API key required). You asked: ${prompt.slice(0, 240)}`
        : 'Stub assistant is ready. Ask a question about this site.',
    };
  }
}
