import { message } from './monitor.js';

export type ComfyUIStatus = {
  /** Whether the ComfyUI /queue endpoint answered with a usable response. */
  up: boolean;
  /** The endpoint that was probed. */
  url: string;
  /** Number of running prompts (length of the queue_running list), or null when unavailable. */
  running: number | null;
  /** Number of pending prompts (length of the queue_pending list), or null when unavailable. */
  pending: number | null;
  checkedAt: string;
  error: string | null;
};

/**
 * Read-only probe of ComfyUI's queue status. ComfyUI is not a managed container:
 * the dashboard shows a ComfyUI tab only while this probe succeeds.
 */
export async function scanComfyUI(url: string, timeoutMs = 3000, fetchImpl: typeof fetch = fetch): Promise<ComfyUIStatus> {
  const checkedAt = new Date().toISOString();
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return { up: false, url, running: null, pending: null, checkedAt, error: `HTTP ${response.status}` };
    }
    const body = await response.json() as { queue_running?: unknown; queue?: unknown; queue_pending?: unknown } | null;
    // ComfyUI reports running prompts in queue_running (older builds: queue) and pending prompts in
    // queue_pending; count the lists, tolerating partial shapes.
    const count = (value: unknown): number | null => Array.isArray(value) ? value.length : null;
    const running = count(body?.queue_running) ?? count(body?.queue);
    const pending = count(body?.queue_pending);
    if (running === null || pending === null) {
      return { up: true, url, running, pending, checkedAt, error: 'Response did not include usable queue_running and queue_pending lists' };
    }
    return { up: true, url, running, pending, checkedAt, error: null };
  } catch (error) {
    return { up: false, url, running: null, pending: null, checkedAt, error: message(error) };
  }
}