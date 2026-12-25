import { Queue } from 'bullmq';
import IORedis from 'ioredis';

const queues = new Map<string, Queue>();
let connection: IORedis | null = null;

export function redisUrl() {
  return process.env.REDIS_URL?.trim() || '';
}

export function redisConnection() {
  const url = redisUrl();
  if (!url) return null;
  if (!connection) {
    connection = new IORedis(url, { maxRetriesPerRequest: null });
  }
  return connection;
}

export interface EnqueueOptions {
  /** Dedup id: enqueueing the same id twice runs the job once. */
  jobId?: string;
  attempts?: number;
  backoffMs?: number;
}

export async function enqueue(
  name: string,
  data: Record<string, unknown>,
  options: EnqueueOptions = {},
) {
  const conn = redisConnection();
  if (!conn) return false;
  let queue = queues.get(name);
  if (!queue) {
    queue = new Queue(name, { connection: conn });
    queues.set(name, queue);
  }
  await queue.add(name, data, {
    removeOnComplete: 200,
    removeOnFail: 200,
    ...(options.jobId ? { jobId: options.jobId } : {}),
    attempts: Math.min(Math.max(options.attempts ?? 1, 1), 5),
    backoff: { type: 'exponential', delay: options.backoffMs ?? 5000 },
  });
  return true;
}
