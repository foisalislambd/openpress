import { ChildProcess, fork } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { Logger } from '@nestjs/common';
import { PluginManifest } from '../plugin-manifest';

export { hostAllowed, isPublicHostname } from '../../security/outbound-url';

export interface PluginRegistration {
  /** Route capability option (rest kind): signed-in user must hold it. */
  capability?: string;
  id: string;
  kind: string;
  event?: string;
  priority?: number;
  slug?: string;
  title?: string;
  menuTitle?: string;
  fields?: unknown;
  widgetId?: string;
  name?: string;
  tag?: string;
  description?: string;
  method?: string;
  path?: string;
  handle?: string;
  file?: string;
  assetKind?: 'style' | 'script';
  assetOptions?: unknown;
  screen?: string;
  entry?: string;
  editor?: string;
  auth?: boolean;
  role?: string;
  sdl?: string;
  args?: string;
  returns?: string;
  collection?: string;
  postType?: string;
  columns?: { key: string; label: string }[];
  html?: string;
  postTypes?: string[];
  attributes?: { key: string; type?: string; label?: string }[];
  /** Block variations (untrusted; sanitized parent-side). */
  variations?: unknown;
  schema?: unknown;
  version?: string;
  noticeType?: string;
  message?: string;
  optionKey?: string;
  optionType?: string;
  optionGroup?: string;
  optionAutoload?: boolean;
  pattern?: string;
  query?: Record<string, string>;
}

interface ReadyMessage {
  type: 'ready';
  registrations: PluginRegistration[];
  error?: string;
}

type ParentMessage =
  | ReadyMessage
  | { type: 'rpc'; id: string; method: string; args: unknown[] }
  | { type: 'invoke-result'; callId: string; ok: boolean; result?: unknown; error?: string }
  | { type: 'log'; level: string; message: string };

export interface SandboxHandle {
  registrations: PluginRegistration[];
  invoke(hookId: string, args: unknown[]): Promise<unknown>;
  dispose(): void;
}

const WALL_MS = 30_000;
const ACTIVATE_MS = 10_000;
const MEMORY_MB = 128;
/** Resource caps enforced in the parent, whatever the plugin process sends. */
export const MAX_PLUGIN_REGISTRATIONS = 500;
export const MAX_PLUGIN_IPC_BYTES = 1_000_000;
export const MAX_PLUGIN_RPC_PER_MINUTE = 600;
export const MAX_PLUGIN_LOGS_PER_MINUTE = 120;
export const MAX_PLUGIN_CONCURRENT_INVOKES = 8;
export const MAX_PLUGIN_QUEUED_INVOKES = 64;

function ipcBytes(value: unknown) {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Sliding-window rate limiter; returns false when the budget is spent. */
function makeRateLimiter(limit: number, windowMs: number) {
  const stamps: number[] = [];
  return () => {
    const now = Date.now();
    while (stamps.length && stamps[0] <= now - windowMs) stamps.shift();
    if (stamps.length >= limit) return false;
    stamps.push(now);
    return true;
  };
}

export function workerFile() {
  const beside = join(__dirname, 'plugin-worker.cjs');
  if (existsSync(beside)) return beside;
  return join(process.cwd(), 'src/extensions/sandbox/plugin-worker.cjs');
}

/**
 * Runs activate() and hook handlers in a child process. Declared permissions
 * are enforced by the parent (PluginsService.bridge) when the child asks for
 * content, storage, mail, or HTTP; worker-side checks are UX only.
 *
 * Residual limits, honestly: the child runs as the SAME uid as the API.
 * Node's --permission model plus the worker's require/global blocklist are
 * defense-in-depth, not a security boundary against determined code: a
 * plugin that finds a Node internal/native escape, or abuses same-uid
 * signals/filesystem access the permission model does not cover, can affect
 * the host. Real isolation needs a different uid, container, or seccomp
 * profile per plugin; until then only install plugins you would run as
 * same-uid code, with the permission review bounding the supported API.
 */
export function startPluginSandbox(options: {
  dir: string;
  manifest: PluginManifest;
  onCall: (method: string, args: unknown[]) => Promise<unknown>;
  logger?: Logger;
}): Promise<SandboxHandle> {
  const worker = workerFile();
  const nodeRoot = dirname(process.execPath);
  const execArgv = [
    '--permission',
    `--allow-fs-read=${resolve(options.dir)}`,
    `--allow-fs-read=${resolve(worker)}`,
    `--allow-fs-read=${nodeRoot}`,
    `--max-old-space-size=${MEMORY_MB}`,
  ];
  const child = fork(worker, [], {
    execArgv,
    cwd: options.dir,
    env: {
      PATH: process.env.PATH || '',
      OPENPRESS_PLUGIN_DIR: resolve(options.dir),
      OPENPRESS_PLUGIN_MAIN: options.manifest.main,
      OPENPRESS_PLUGIN_MANIFEST: JSON.stringify(options.manifest),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const logger = options.logger ?? new Logger(`plugin:${options.manifest.id}`);
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-2000);
  });
  // Drain stdout: a plugin printing >64KB must not block on a full pipe.
  // Output is discarded; ctx.logger is the supported log path (capped).
  child.stdout?.on('data', () => undefined);
  const rpcAllowed = makeRateLimiter(MAX_PLUGIN_RPC_PER_MINUTE, 60_000);
  const logAllowed = makeRateLimiter(MAX_PLUGIN_LOGS_PER_MINUTE, 60_000);
  const send = (message: unknown) => {
    try {
      child.send(message as never);
    } catch {
      // Channel closed (plugin exited); the exit handler settles waiters.
    }
  };

  return new Promise((resolveReady, rejectReady) => {
    const invokes = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
    let settled = false;
    let invokeSeq = 0;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectReady(error);
    };
    const activateTimer = setTimeout(() => fail(new Error('Plugin activate() timed out')), ACTIVATE_MS);

    const onMessage = (raw: ParentMessage) => {
      if (!raw || typeof raw !== 'object') return;
      if (raw.type === 'log') {
        if (!logAllowed()) return;
        const message = String(raw.message ?? '').slice(0, 500);
        if (raw.level === 'error') logger.error(message);
        else if (raw.level === 'warn') logger.warn(message);
        else logger.log(message);
        return;
      }
      if (raw.type === 'rpc') {
        const reply = (ok: boolean, payload: { result?: unknown; error?: string }) =>
          send({ type: 'rpc-result', id: raw.id, ok, ...payload });
        if (typeof raw.method !== 'string' || raw.method.length > 80 || !Array.isArray(raw.args)) {
          reply(false, { error: 'Invalid plugin call' });
          return;
        }
        if (ipcBytes(raw.args) > MAX_PLUGIN_IPC_BYTES) {
          reply(false, { error: 'Plugin call arguments are too large' });
          return;
        }
        if (!rpcAllowed()) {
          reply(false, { error: 'Plugin call rate limit exceeded' });
          return;
        }
        Promise.resolve()
          .then(() => options.onCall(raw.method, raw.args))
          .then(
            (result) => {
              if (ipcBytes(result) > MAX_PLUGIN_IPC_BYTES) {
                reply(false, { error: 'Plugin call result is too large' });
                return;
              }
              reply(true, { result });
            },
            (error: unknown) =>
              reply(false, {
                error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
              }),
          );
        return;
      }
      if (raw.type === 'invoke-result') {
        const waiter = invokes.get(raw.callId);
        if (!waiter) return;
        invokes.delete(raw.callId);
        if (!raw.ok) waiter.reject(new Error(String(raw.error || 'Plugin hook failed').slice(0, 500)));
        else if (ipcBytes(raw.result) > MAX_PLUGIN_IPC_BYTES) {
          waiter.reject(new Error('Plugin hook result is too large'));
        } else waiter.resolve(raw.result);
        return;
      }
      if (raw.type === 'ready') {
        clearTimeout(activateTimer);
        if (raw.error) {
          fail(new Error(String(raw.error).slice(0, 500)));
          return;
        }
        settled = true;
        const registrations = (Array.isArray(raw.registrations) ? raw.registrations : [])
          .filter(
            (item) =>
              item &&
              typeof item === 'object' &&
              typeof item.id === 'string' &&
              item.id.length <= 80 &&
              typeof item.kind === 'string' &&
              item.kind.length <= 40 &&
              ipcBytes(item) <= 65_536,
          )
          .slice(0, MAX_PLUGIN_REGISTRATIONS);
        resolveReady(handle(child, registrations, invokes, () => ++invokeSeq));
      }
    };

    child.on('message', onMessage);
    child.on('error', (error) => fail(error));
    child.on('exit', (code) => {
      if (!settled) fail(new Error(stderr.trim() || `Plugin process exited (${code ?? 'unknown'})`));
    });
  });
}

function handle(
  child: ChildProcess,
  registrations: PluginRegistration[],
  invokes: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>,
  nextId: () => number,
): SandboxHandle {
  let dead = false;
  // Invoke semaphore: public REST/forms/shortcodes must not pile unbounded
  // parallel invokes onto one plugin process.
  let running = 0;
  const queue: Array<{ start: () => void; reject: (error: Error) => void }> = [];
  const pump = () => {
    while (!dead && running < MAX_PLUGIN_CONCURRENT_INVOKES && queue.length) {
      const next = queue.shift()!;
      running += 1;
      next.start();
    }
  };
  const crash = () => {
    dead = true;
    for (const waiter of invokes.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error('Plugin process stopped'));
    }
    invokes.clear();
    for (const queued of queue.splice(0)) queued.reject(new Error('Plugin process stopped'));
  };
  child.on('exit', crash);
  return {
    registrations,
    invoke(hookId, args) {
      if (dead) return Promise.reject(new Error('Plugin process stopped'));
      if (ipcBytes(args) > MAX_PLUGIN_IPC_BYTES) {
        return Promise.reject(new Error('Plugin hook arguments are too large'));
      }
      if (queue.length >= MAX_PLUGIN_QUEUED_INVOKES) {
        return Promise.reject(new Error('Plugin is busy; too many queued calls'));
      }
      return new Promise((resolve, reject) => {
        let settledInvoke = false;
        const finish = (settle: () => void) => {
          if (settledInvoke) return;
          settledInvoke = true;
          running -= 1;
          settle();
          pump();
        };
        const start = () => {
          const callId = `call-${nextId()}`;
          const timer = setTimeout(() => {
            invokes.delete(callId);
            child.kill('SIGKILL');
            finish(() => reject(new Error('Plugin hook exceeded 30s')));
          }, WALL_MS);
          invokes.set(callId, {
            resolve: (value) => {
              clearTimeout(timer);
              finish(() => resolve(value));
            },
            reject: (error) => {
              clearTimeout(timer);
              finish(() => reject(error));
            },
            timer,
          });
          try {
            child.send({ type: 'invoke', callId, hookId, args });
          } catch {
            invokes.delete(callId);
            clearTimeout(timer);
            finish(() => reject(new Error('Plugin process stopped')));
          }
        };
        // Queue wait is bounded too: a queued call that never starts fails
        // instead of hanging the request path forever.
        const queueTimer = setTimeout(() => {
          const index = queue.findIndex((item) => item.start === startQueued);
          if (index !== -1) {
            queue.splice(index, 1);
            reject(new Error('Plugin hook timed out in queue'));
          }
        }, WALL_MS);
        const startQueued = () => {
          clearTimeout(queueTimer);
          start();
        };
        queue.push({
          start: startQueued,
          reject: (error) => {
            clearTimeout(queueTimer);
            reject(error);
          },
        });
        pump();
      });
    },
    dispose() {
      dead = true;
      for (const queued of queue.splice(0)) queued.reject(new Error('Plugin process stopped'));
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 1000).unref?.();
    },
  };
}
