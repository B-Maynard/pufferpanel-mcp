import type { Config } from './config.js';
import { fillTemplate } from './util.js';

/** An error returned by the PufferPanel API, or by authentication. */
export class PanelError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'PanelError';
  }
}

export type QueryValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  /** Query parameters. `''` produces a bare `key=` (used for presence flags). */
  query?: Record<string, QueryValue>;
  /** JSON request body. */
  json?: unknown;
  /** Raw text request body, sent as text/plain. */
  text?: string;
  /** What to do with a successful response body. Defaults to parsing JSON when present. */
  expect?: 'json' | 'text';
}

const FALLBACK_TOKEN_TTL_S = 3600;
const TOKEN_REFRESH_MARGIN_S = 60;

/**
 * Minimal authenticated client for the PufferPanel REST API.
 *
 * Authenticates with the OAuth2 client-credentials grant, caches the bearer
 * token until shortly before it expires, and retries once if the panel says
 * the token is no longer valid.
 */
export class PanelClient {
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(
    private readonly config: Config,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (config.panelUrl.startsWith('http://') && !isLocalHost(config.panelUrl)) {
      console.error(
        'pufferpanel-mcp: warning: PUFFERPANEL_URL uses plain http; the client secret will be sent unencrypted.',
      );
    }
  }

  /** Perform an API request. `path` is absolute on the panel, e.g. `/api/servers`. */
  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    return this.send<T>(method, path, opts, true);
  }

  private async send<T>(
    method: string,
    path: string,
    opts: RequestOptions,
    allowRetry: boolean,
  ): Promise<T> {
    const accessToken = await this.getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };

    let body: string | undefined;
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers['Content-Type'] = 'application/json';
    } else if (opts.text !== undefined) {
      body = opts.text;
      headers['Content-Type'] = 'text/plain; charset=utf-8';
    }

    const url = this.config.panelUrl + path + buildQuery(opts.query);
    const res = await this.fetchWithTimeout(url, { method, headers, body }, `${method} ${path}`);

    if (res.status === 401 && allowRetry) {
      await res.body?.cancel();
      this.token = null;
      return this.send<T>(method, path, opts, false);
    }

    if (!res.ok) {
      throw await panelErrorFrom(res, `${method} ${path}`);
    }

    if (res.status === 204) {
      await res.body?.cancel();
      return undefined as T;
    }

    const text = await res.text();
    if (opts.expect === 'text') {
      return text as T;
    }
    if (text.length === 0) {
      return undefined as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) {
      return this.token.value;
    }
    if (!this.pendingToken) {
      this.pendingToken = this.fetchAccessToken().finally(() => {
        this.pendingToken = null;
      });
    }
    return this.pendingToken;
  }

  private async fetchAccessToken(): Promise<string> {
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    const res = await this.fetchWithTimeout(
      `${this.config.panelUrl}/oauth2/token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      },
      'authenticate',
    );

    if (!res.ok) {
      const err = await panelErrorFrom(res, 'Authentication');
      throw new PanelError(
        `${err.message}. Check PUFFERPANEL_CLIENT_ID and PUFFERPANEL_CLIENT_SECRET.`,
        err.status,
        err.code,
      );
    }

    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new PanelError('Authentication response did not include an access token', res.status);
    }
    const ttl = (data.expires_in ?? FALLBACK_TOKEN_TTL_S) - TOKEN_REFRESH_MARGIN_S;
    this.token = {
      value: data.access_token,
      expiresAt: Date.now() + Math.max(ttl, 30) * 1000,
    };
    return data.access_token;
  }

  /**
   * Stream a file body to a server path (raw bytes, not multipart). `openBody` is called again on a
   * re-authentication retry, so each attempt gets a fresh stream.
   */
  async upload(path: string, openBody: () => ReadableStream<Uint8Array>): Promise<void> {
    const send = async (allowRetry: boolean): Promise<void> => {
      const accessToken = await this.getAccessToken();
      const res = await this.fetchWithTimeout(
        this.config.panelUrl + path,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/octet-stream' },
          body: openBody(),
          duplex: 'half',
        } as RequestInit,
        `PUT ${path}`,
        null,
      );
      if (res.status === 401 && allowRetry) {
        await res.body?.cancel();
        this.token = null;
        return send(false);
      }
      if (!res.ok) {
        throw await panelErrorFrom(res, `PUT ${path}`);
      }
      await res.body?.cancel();
    };
    return send(true);
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    label: string,
    /** `null` means no overall timeout (used for uploads, whose duration scales with file size). */
    timeoutMs: number | null = this.config.timeoutMs,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${label}: could not reach the panel at ${this.config.panelUrl} (${reason})`);
    }
  }
}

function buildQuery(query?: Record<string, QueryValue>): string {
  if (!query) {
    return '';
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) {
      continue;
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

async function panelErrorFrom(res: Response, label: string): Promise<PanelError> {
  const raw = await res.text().catch(() => '');
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }

  // The panel nests API errors as {"error": {"msg", "code", "metadata"}}. OAuth errors are flat strings.
  const nested = isObject(parsed?.error) ? (parsed?.error as PanelErrorBody) : undefined;
  const flat = (parsed ?? {}) as PanelErrorBody;
  const body: PanelErrorBody = nested ?? flat;
  const flatError = typeof parsed?.error === 'string' ? parsed.error : undefined;
  const flatDescription = typeof parsed?.error_description === 'string' ? parsed.error_description : undefined;

  const detail =
    (typeof body.msg === 'string' && body.msg && fillTemplate(body.msg, body.metadata)) ||
    flatDescription ||
    flatError ||
    raw.trim().slice(0, 300) ||
    res.statusText ||
    'request failed';

  let hint = '';
  if (res.status === 403) {
    hint = ' (the OAuth client lacks the scope this action needs)';
  }
  return new PanelError(
    `${label} failed with HTTP ${res.status}: ${detail}${hint}`,
    res.status,
    body.code ?? flatError,
  );
}

interface PanelErrorBody {
  msg?: unknown;
  code?: string;
  metadata?: Record<string, unknown>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLocalHost(url: string): boolean {
  const host = new URL(url).hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}
