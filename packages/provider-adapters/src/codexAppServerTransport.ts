import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { CodexAppServerTransport, CodexToolHandler } from './codexAppServerSession.js';
import { providerLaunch } from './windowsNpmShim.js';

type PendingRequest = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};

export interface CodexStdioTransport extends CodexAppServerTransport {
  /** Aborted when admission stops, including after a tool callback returns.
   * This is not confirmation that the process tree has terminated. */
  readonly signal: AbortSignal;
  close(): Promise<void>;
  onToolCall(handler: CodexToolHandler): () => void;
}

export async function openCodexAppServerTransport(input: {
  command: string;
  argv: string[];
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  toolCallTimeoutMs?: number;
  /** Only the fixed native setup tool may wait for recipient browser approval. */
  setupApprovalTimeoutMs?: number;
  maximumFrameBytes?: number;
  experimentalApi?: boolean;
}): Promise<CodexStdioTransport> {
  const timeoutMs = input.requestTimeoutMs ?? 15_000;
  const toolCallTimeoutMs = input.toolCallTimeoutMs ?? 30_000;
  const maximumFrameBytes = input.maximumFrameBytes ?? 5_000_000;
  if (!isAbsolute(input.cwd) || !input.command || !Array.isArray(input.argv)
    || input.argv.some(arg => typeof arg !== 'string')
    || (input.experimentalApi !== undefined && typeof input.experimentalApi !== 'boolean')
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000
    || !Number.isInteger(toolCallTimeoutMs) || toolCallTimeoutMs < 1 || toolCallTimeoutMs > 60_000
    || (input.setupApprovalTimeoutMs !== undefined && (input.experimentalApi !== true
      || !Number.isInteger(input.setupApprovalTimeoutMs) || input.setupApprovalTimeoutMs < 1 || input.setupApprovalTimeoutMs > 2_700_000))
    || !Number.isInteger(maximumFrameBytes) || maximumFrameBytes < 1_024 || maximumFrameBytes > 5_000_000) {
    throw new Error('codex_app_server_launch_invalid');
  }
  const env = input.environment ?? process.env;
  const launch = providerLaunch(input.command, input.argv, env);
  const child = spawn(launch.command, launch.argv, {
    cwd: input.cwd, env,
    shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    detached: process.platform === 'linux',
  });
  function stopOwnedTree(signal: NodeJS.Signals) {
    if (!child.pid) return;
    if (process.platform !== 'linux') { child.kill(signal); return; }
    // The detached launch establishes a group owned only by this transport.
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  child.stderr.resume();
  const pending = new Map<number, PendingRequest>();
  const listeners = new Set<(event: unknown) => void>();
  let toolHandler: CodexToolHandler | undefined;
  let handlingTool = false;
  let activeTool: AbortController | undefined;
  const serverIds = new Set<string>();
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  let stopped = false;
  let closed = false;
  const lifetime = new AbortController();
  const processClosed = new Promise<void>(resolve => child.once('close', () => {
    closed = true;
    resolve();
  }));

  function stopAdmission(reason: string) {
    if (stopped) return false;
    stopped = true;
    lifetime.abort();
    activeTool?.abort();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
    return true;
  }

  function fail(reason: string) {
    if (!stopAdmission(reason)) return;
    stopOwnedTree('SIGTERM');
  }

  function send(message: Record<string, unknown>) {
    if (stopped || !child.stdin.writable) throw new Error('codex_app_server_unavailable');
    const frame = `${JSON.stringify(message)}\n`;
    if (Buffer.byteLength(frame) > 131_072) throw new Error('codex_app_server_request_too_large');
    child.stdin.write(frame);
  }

  function acceptFrame(frame: Buffer) {
    if (frame.length > maximumFrameBytes) {
      fail('codex_app_server_frame_too_large');
      return;
    }
    let message: unknown;
    try { message = JSON.parse(frame.toString('utf8')); }
    catch { fail('codex_app_server_frame_invalid'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      fail('codex_app_server_frame_invalid');
      return;
    }
    const value = message as Record<string, unknown>;
    if (typeof value.method === 'string' && value.id != null) {
      const id = value.id, key = `${typeof id}:${String(id)}`;
      if (value.method !== 'item/tool/call' || !toolHandler
        || !(typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)
          || typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)
        || !value.params || typeof value.params !== 'object' || Array.isArray(value.params)
        || serverIds.has(key) || serverIds.size >= 4096 || handlingTool) {
        fail('codex_app_server_unexpected_request'); return;
      }
      serverIds.add(key); handlingTool = true;
      const handler = toolHandler;
      const callbackTimeoutMs = (value.params as Record<string, unknown>).tool === 'dharma_setup_reference'
        ? input.setupApprovalTimeoutMs ?? toolCallTimeoutMs : toolCallTimeoutMs;
      const admission = new AbortController();
      activeTool = admission;
      let timer: NodeJS.Timeout | undefined;
      let rejectCancelled: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        rejectCancelled = () => reject(new Error('cancelled'));
      });
      const cancel = () => rejectCancelled!();
      admission.signal.addEventListener('abort', cancel, { once: true });
      const unavailable = { success: false, contentItems: [{ type: 'inputText' as const, text: 'codex_session_tool_unavailable' }] };
      void Promise.race([
        cancelled,
        Promise.resolve().then(() => handler(value.params as Record<string, unknown>, { signal: admission.signal })).catch(() => unavailable),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          admission.abort(); reject(new Error('timeout'));
        }, callbackTimeoutMs); }),
      ]).then(result => {
        if (stopped || admission.signal.aborted) return;
        if (typeof result?.success !== 'boolean' || !Array.isArray(result.contentItems)
          || Object.keys(result).sort().join(',') !== 'contentItems,success'
          || result.contentItems.length !== 1 || result.contentItems[0]?.type !== 'inputText'
          || Object.keys(result.contentItems[0]).sort().join(',') !== 'text,type'
          || typeof result.contentItems[0].text !== 'string' || Buffer.byteLength(result.contentItems[0].text) > 16000) {
          fail('codex_app_server_tool_response_invalid'); return;
        }
        send({ id, result });
      }).catch(() => fail('codex_app_server_tool_unconfirmed')).finally(() => {
        admission.signal.removeEventListener('abort', cancel);
        if (timer) clearTimeout(timer); handlingTool = false;
        if (activeTool === admission) activeTool = undefined;
      });
      return;
    }
    if (typeof value.id === 'number') {
      if (typeof value.method === 'string') {
        fail('codex_app_server_unexpected_request');
        return;
      }
      const entry = pending.get(value.id);
      if (!entry) return;
      pending.delete(value.id);
      clearTimeout(entry.timer);
      if (value.error != null) {
        const code = typeof value.error === 'object' && value.error !== null
          ? (value.error as Record<string, unknown>).code : null;
        entry.reject(new Error(`codex_app_server_request_failed:${entry.method}:${String(code ?? 'unknown')}`));
      } else if ('result' in value) entry.resolve(value.result);
      else entry.reject(new Error('codex_app_server_response_invalid'));
      return;
    }
    if (typeof value.method !== 'string' || value.id != null) {
      fail('codex_app_server_frame_invalid');
      return;
    }
    for (const listener of listeners) {
      try { listener(value); } catch { /* A listener cannot break transport framing. */ }
    }
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (stopped) return;
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const lineEnd = buffer.indexOf(10);
      if (lineEnd < 0) break;
      const frame = buffer.subarray(0, lineEnd);
      buffer = buffer.subarray(lineEnd + 1);
      acceptFrame(frame);
      if (stopped) return;
    }
    if (buffer.length > maximumFrameBytes) fail('codex_app_server_frame_too_large');
  });
  child.stdin.on('error', () => fail('codex_app_server_write_failed'));
  child.stdout.on('error', () => fail('codex_app_server_read_failed'));
  child.stdout.on('end', () => fail('codex_app_server_closed'));
  child.stderr.on('error', () => fail('codex_app_server_stderr_failed'));
  child.on('error', () => fail('codex_app_server_spawn_failed'));
  child.on('exit', () => fail('codex_app_server_closed'));
  child.on('close', () => fail('codex_app_server_closed'));

  const transport: CodexStdioTransport = {
    get signal() { return lifetime.signal; },
    request(method, params) {
      if (!method || !params || typeof params !== 'object') {
        return Promise.reject(new Error('codex_app_server_request_invalid'));
      }
      if (stopped) return Promise.reject(new Error('codex_app_server_unavailable'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`codex_app_server_request_timeout:${method}`));
          fail('codex_app_server_request_timeout');
        }, timeoutMs);
        pending.set(id, { method, resolve, reject, timer });
        try { send({ id, method, params }); }
        catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
          fail('codex_app_server_write_failed');
        }
      });
    },
    onNotification(listener) {
      if (stopped) throw new Error('codex_app_server_unavailable');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onToolCall(handler) {
      if (stopped || toolHandler || typeof handler !== 'function') throw new Error('codex_app_server_tool_handler_unavailable');
      toolHandler = handler;
      return () => { if (toolHandler === handler) toolHandler = undefined; };
    },
    async close() {
      stopAdmission('codex_app_server_closed');
      child.stdin.end();
      if (closed) return;
      stopOwnedTree('SIGTERM');
      let timer: NodeJS.Timeout | undefined;
      const graceful = await Promise.race([
        processClosed.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!graceful) stopOwnedTree('SIGKILL');
      timer = undefined;
      const finished = await Promise.race([
        processClosed.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!finished) throw new Error('codex_app_server_close_timeout');
    },
  };
  try {
    await transport.request('initialize', {
      clientInfo: { name: 'dharma-agent-fabric-bridge', title: 'Dharma Agent Fabric Bridge', version: '0.0.0' },
      ...(input.experimentalApi === true ? { capabilities: { experimentalApi: true } } : {}),
    });
    send({ method: 'initialized', params: {} });
    return transport;
  } catch (error) {
    await transport.close();
    throw error;
  }
}
