import { PanelError, type PanelClient } from './panel-client.js';
import { compactTimestamp, sleep } from './util.js';

export interface ServerStatus {
  running?: boolean;
  installing?: boolean;
}

/** Shape of GET /api/servers/:id/console. The panel sends `logs` as base64 (a Go []byte). */
interface ConsoleResponse {
  epoch: number;
  logs: string | null;
}

/** Strings the panel writes to the console during an install (see servers/server.go). */
const INSTALL_STARTED = 'Installing server';
const INSTALL_DONE = 'Server installed';
const INSTALL_FAILED = 'Failed to install server';

export type InstallState = 'installed' | 'failed' | 'in_progress' | 'unknown' | 'started';

export interface InstallResult {
  state: InstallState;
  message: string;
  logTail: string[];
}

function lastLines(text: string, count = 20): string[] {
  return text.split(/\r?\n/).filter(Boolean).slice(-count);
}

export function serverPath(serverId: string, suffix = ''): string {
  return `/api/servers/${encodeURIComponent(serverId)}${suffix}`;
}

export async function getStatus(client: PanelClient, serverId: string): Promise<ServerStatus> {
  return client.request<ServerStatus>('GET', serverPath(serverId, '/status'));
}

/** Throws unless the server is fully idle. The panel rejects definition edits and restores otherwise. */
export async function assertIdle(client: PanelClient, serverId: string, action: string): Promise<void> {
  const status = await getStatus(client, serverId);
  if (status.installing) {
    throw new Error(`Cannot ${action} while the server is installing. Wait for the install to finish.`);
  }
  if (status.running) {
    throw new Error(`Cannot ${action} while the server is running. Stop it first with pp_power action "stop".`);
  }
}

/**
 * Every variable on a server, including ones users cannot edit. GET /data only returns
 * user-editable variables, so read the definition (which carries the full `data` map) and
 * fall back to /data only if the client lacks the definition-view scope.
 */
export async function readAllVariables(client: PanelClient, serverId: string): Promise<Record<string, unknown>> {
  try {
    const def = await client.request<{ data?: unknown }>('GET', serverPath(serverId, '/definition'));
    return isRecord(def.data) ? def.data : {};
  } catch (err) {
    if (!(err instanceof PanelError) || err.status !== 403) {
      throw err;
    }
    const wrapped = await client.request<{ data?: unknown }>('GET', serverPath(serverId, '/data'));
    return isRecord(wrapped.data) ? wrapped.data : {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeLogs(logs: string | null): string {
  if (!logs) {
    return '';
  }
  return Buffer.from(logs, 'base64').toString('utf8');
}

export async function readConsole(
  client: PanelClient,
  serverId: string,
  since = 0,
): Promise<{ epoch: number; text: string }> {
  const res = await client.request<ConsoleResponse>('GET', serverPath(serverId, '/console'), {
    query: { time: since },
  });
  return { epoch: res.epoch, text: decodeLogs(res.logs) };
}

/** Create a backup named after the change it precedes. Returns the backup name. */
export async function backupBeforeChange(
  client: PanelClient,
  serverId: string,
  label: string,
): Promise<string> {
  const safeLabel = label.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
  const name = `pre-${safeLabel}-${compactTimestamp()}`;
  await client.request('POST', serverPath(serverId, '/backup/create'), { query: { name } });
  return name;
}

/**
 * Start an install and optionally wait for it to finish.
 *
 * The install runs asynchronously on the panel. We follow the console from a
 * cursor taken just before the call and stop when the panel reports success or
 * failure, or when the wait budget runs out.
 */
export async function runInstall(
  client: PanelClient,
  serverId: string,
  waitSeconds: number,
  pollMs = 3000,
): Promise<InstallResult> {
  const before = await readConsole(client, serverId, 0);
  let cursor = before.epoch;

  await client.request('POST', serverPath(serverId, '/install'));

  if (waitSeconds <= 0) {
    return { state: 'started', message: 'Install started. Check progress with pp_read_console or pp_get_server_status.', logTail: [] };
  }

  const startedAt = Date.now();
  const deadline = startedAt + waitSeconds * 1000;
  let transcript = '';

  for (;;) {
    const chunk = await readConsole(client, serverId, cursor);
    cursor = chunk.epoch;
    transcript += chunk.text;

    const logTail = transcript.split(/\r?\n/).filter(Boolean).slice(-20);

    if (transcript.includes(INSTALL_DONE)) {
      return { state: 'installed', message: 'Install finished successfully.', logTail };
    }
    if (transcript.includes(INSTALL_FAILED)) {
      return {
        state: 'failed',
        message: 'Install failed. See logTail for the panel output, and check the server console for details.',
        logTail,
      };
    }

    const status = await getStatus(client, serverId);
    const elapsed = Date.now() - startedAt;
    const sawStart = transcript.includes(INSTALL_STARTED);
    if (!status.installing && (sawStart || elapsed > 15_000)) {
      // The install may have finished between the console read and the status check.
      const final = await readConsole(client, serverId, cursor);
      cursor = final.epoch;
      transcript += final.text;
      if (transcript.includes(INSTALL_DONE)) {
        return { state: 'installed', message: 'Install finished successfully.', logTail: lastLines(transcript) };
      }
      if (transcript.includes(INSTALL_FAILED)) {
        return { state: 'failed', message: 'Install failed. See logTail for the panel output.', logTail: lastLines(transcript) };
      }
      return {
        state: 'unknown',
        message: 'The install stopped without a success or failure message. Check the console output.',
        logTail: lastLines(transcript),
      };
    }

    if (Date.now() >= deadline) {
      return {
        state: 'in_progress',
        message: `Install is still running after ${waitSeconds}s. Check later with pp_get_server_status or pp_read_console.`,
        logTail,
      };
    }
    await sleep(pollMs);
  }
}
