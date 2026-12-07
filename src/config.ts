export interface Config {
  /** Base URL of the panel, without a trailing slash. */
  panelUrl: string;
  clientId: string;
  clientSecret: string;
  /** Optional CurseForge API key. Enables modpack search and version lookups. */
  curseforgeApiKey?: string;
  /** Per-request timeout for panel and CurseForge calls. */
  timeoutMs: number;
  /** Local folder the agent may upload from. Uploads are disabled when unset. */
  uploadDir?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ConfigError(`Missing required environment variable ${name}`);
  }
  return value;
}

export interface HttpOptions {
  /** Address to bind. Defaults to loopback; the Docker image sets 0.0.0.0. */
  host: string;
  port: number;
  /** Bearer token every /mcp request must present. */
  authToken: string;
}

/** Which transport to serve. `stdio` is the default for MCP clients that spawn the process. */
export type TransportMode = 'stdio' | 'http';

export function loadTransportMode(env: NodeJS.ProcessEnv = process.env): TransportMode {
  const raw = (env.MCP_TRANSPORT?.trim() || 'stdio').toLowerCase();
  if (raw !== 'stdio' && raw !== 'http') {
    throw new ConfigError('MCP_TRANSPORT must be "stdio" or "http"');
  }
  return raw;
}

export function loadHttpOptions(env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const authToken = required(env, 'MCP_AUTH_TOKEN');
  if (authToken.length < 16) {
    throw new ConfigError('MCP_AUTH_TOKEN must be at least 16 characters');
  }

  const portRaw = env.MCP_HTTP_PORT?.trim();
  const port = portRaw ? Number(portRaw) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('MCP_HTTP_PORT must be an integer between 1 and 65535');
  }

  return {
    host: env.MCP_HTTP_HOST?.trim() || '127.0.0.1',
    port,
    authToken,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawUrl = required(env, 'PUFFERPANEL_URL');
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigError(`PUFFERPANEL_URL is not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError('PUFFERPANEL_URL must start with http:// or https://');
  }

  const timeoutRaw = env.PUFFERPANEL_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ConfigError('PUFFERPANEL_TIMEOUT_MS must be a positive number of milliseconds');
  }

  const uploadDir = env.PUFFERPANEL_UPLOAD_DIR?.trim();

  return {
    panelUrl: rawUrl.replace(/\/+$/, ''),
    clientId: required(env, 'PUFFERPANEL_CLIENT_ID'),
    clientSecret: required(env, 'PUFFERPANEL_CLIENT_SECRET'),
    curseforgeApiKey: env.CURSEFORGE_API_KEY?.trim() || undefined,
    timeoutMs,
    uploadDir: uploadDir ? uploadDir : undefined,
  };
}
