import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Config, HttpOptions } from './config.js';
import { createServer } from './server.js';

const MCP_PATH = '/mcp';
const HEALTH_PATH = '/healthz';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_IDLE_MS = 30 * 60_000;

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
}

export interface RunningHttpServer {
  /** The underlying Node HTTP server, for its bound address. */
  http: Server;
  /** Close all MCP sessions and stop listening. */
  close(): Promise<void>;
}

export interface HttpServerExtras {
  /** Replaces the global fetch used for panel calls. Tests use this to point at a fake panel. */
  fetchImpl?: typeof fetch;
  /** How long a session may sit without requests before it is dropped. */
  sessionIdleMs?: number;
}

/**
 * Serve the MCP server over Streamable HTTP at /mcp, with one MCP server per client session.
 * Every /mcp request needs `Authorization: Bearer <token>`. /healthz needs no auth and reveals nothing.
 */
export function startHttpServer(
  config: Config,
  options: HttpOptions,
  extras: HttpServerExtras = {},
): Promise<RunningHttpServer> {
  const sessions = new Map<string, Session>();
  const idleMs = extras.sessionIdleMs ?? DEFAULT_IDLE_MS;
  const expectedAuth = Buffer.from(`Bearer ${options.authToken}`);

  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, session] of sessions) {
      if (session.lastSeen < cutoff) {
        sessions.delete(id);
        void session.server.close();
      }
    }
  }, Math.min(idleMs, 60_000));
  sweep.unref();

  function authorized(req: IncomingMessage): boolean {
    const given = Buffer.from(req.headers.authorization ?? '');
    return given.length === expectedAuth.length && timingSafeEqual(given, expectedAuth);
  }

  function findSession(req: IncomingMessage, res: ServerResponse): Session | undefined {
    const id = req.headers['mcp-session-id'];
    const session = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!session) {
      sendJson(res, 404, jsonRpcError(-32001, 'Session not found'));
      return undefined;
    }
    session.lastSeen = Date.now();
    return session;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body === undefined) {
        sendJson(res, 400, jsonRpcError(-32700, 'Parse error: empty request body'));
        return;
      }
      if (req.headers['mcp-session-id']) {
        const session = findSession(req, res);
        if (session) {
          await session.transport.handleRequest(req, res, body);
        }
        return;
      }
      if (!isInitializeRequest(body)) {
        sendJson(res, 400, jsonRpcError(-32000, 'Bad Request: no session ID; send an initialize request first'));
        return;
      }
      await openSession(req, res, body);
      return;
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      const session = findSession(req, res);
      if (session) {
        await session.transport.handleRequest(req, res);
      }
      return;
    }

    res.setHeader('Allow', 'GET, POST, DELETE');
    sendJson(res, 405, jsonRpcError(-32000, 'Method not allowed'));
  }

  async function openSession(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const server = createServer(config, extras.fetchImpl);
    let sessionId: string | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // The SDK calls this before it writes the initialize response, so the
      // session exists by the time the client sees its ID.
      onsessioninitialized: (id) => {
        sessionId = id;
        sessions.set(id, { transport, server, lastSeen: Date.now() });
      },
    });
    // Set before connect(): Protocol.connect chains onto an existing onclose handler.
    transport.onclose = () => {
      if (sessionId) {
        sessions.delete(sessionId);
      }
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    if (!sessionId) {
      // Initialize did not produce a session; nothing else will close this server.
      await server.close();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (path === HEALTH_PATH) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (path !== MCP_PATH) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (!authorized(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    await handleMcp(req, res);
  }

  const http = createHttpServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof BodyError) {
        sendJson(res, err.status, jsonRpcError(-32700, err.message));
        return;
      }
      console.error('pufferpanel-mcp: request failed', err);
      if (!res.headersSent) {
        sendJson(res, 500, jsonRpcError(-32603, 'Internal server error'));
      }
    });
  });

  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.host, () => {
      http.off('error', reject);
      resolve({
        http,
        async close() {
          clearInterval(sweep);
          const open = [...sessions.values()];
          sessions.clear();
          await Promise.all(open.map((s) => s.server.close().catch(() => undefined)));
          await new Promise<void>((done) => http.close(() => done()));
        },
      });
    });
  });
}

class BodyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) {
      throw new BodyError('Request body too large', 413);
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BodyError('Parse error: body is not valid JSON', 400);
  }
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}
