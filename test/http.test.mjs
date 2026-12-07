import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFakePanel } from './fake-panel.mjs';
import { testConfig } from './harness.mjs';
import { loadHttpOptions, loadTransportMode, ConfigError } from '../dist/config.js';
import { startHttpServer } from '../dist/http.js';

const TOKEN = 'test-token-0123456789';

describe('http configuration', () => {
  test('transport defaults to stdio and accepts http', () => {
    assert.equal(loadTransportMode({}), 'stdio');
    assert.equal(loadTransportMode({ MCP_TRANSPORT: ' HTTP ' }), 'http');
    assert.throws(() => loadTransportMode({ MCP_TRANSPORT: 'sse' }), ConfigError);
  });

  test('http mode requires a token of at least 16 characters', () => {
    assert.throws(() => loadHttpOptions({}), /MCP_AUTH_TOKEN/);
    assert.throws(() => loadHttpOptions({ MCP_AUTH_TOKEN: 'short' }), /at least 16/);
  });

  test('http defaults to loopback on port 3000', () => {
    const opts = loadHttpOptions({ MCP_AUTH_TOKEN: TOKEN });
    assert.deepEqual(opts, { host: '127.0.0.1', port: 3000, authToken: TOKEN });
  });

  test('rejects an invalid port', () => {
    assert.throws(() => loadHttpOptions({ MCP_AUTH_TOKEN: TOKEN, MCP_HTTP_PORT: '70000' }), ConfigError);
    assert.throws(() => loadHttpOptions({ MCP_AUTH_TOKEN: TOKEN, MCP_HTTP_PORT: 'abc' }), ConfigError);
  });
});

describe('streamable http transport', () => {
  let fake;
  let running;
  let base;

  before(async () => {
    fake = createFakePanel();
    fake.makeServer('s1');
    running = await startHttpServer(
      testConfig,
      { host: '127.0.0.1', port: 0, authToken: TOKEN },
      { fetchImpl: fake.fetch, sessionIdleMs: 60_000 },
    );
    const { port } = running.http.address();
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await running.close();
  });

  test('healthz responds without auth', async () => {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  test('mcp rejects requests without a bearer token', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
  });

  test('mcp rejects a wrong bearer token', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer not-the-token-0000',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(res.status, 401);
  });

  test('unknown paths return 404', async () => {
    const res = await fetch(`${base}/elsewhere`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 404);
  });

  test('a non-initialize request without a session is refused', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 400);
  });

  test('malformed JSON is a parse error', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${TOKEN}`,
      },
      body: '{not json',
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, -32700);
  });

  test('a client can list tools and call a panel tool over http', async () => {
    const client = new Client({ name: 'http-test', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('pp_get_server'));
      assert.ok(names.includes('pp_list_servers'));

      const result = await client.callTool({ name: 'pp_get_server', arguments: { serverId: 's1' } });
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.server.id, 's1');
    } finally {
      await client.close();
    }
  });

  test('a closed session ID is no longer accepted', async () => {
    const client = new Client({ name: 'http-test-2', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    await client.connect(transport);
    const sessionId = transport.sessionId;
    assert.ok(sessionId);
    // terminateSession sends DELETE; client.close() alone leaves the session open.
    await transport.terminateSession();
    await client.close();

    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${TOKEN}`,
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(res.status, 404);
  });
});
