import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';

/** Connect an MCP client to the server in-process. `config` is a full Config object. */
export async function connect(config, fetchImpl) {
  const server = createServer(config, fetchImpl);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = res.content?.[0]?.text ?? '';
      if (res.isError) {
        return { isError: true, text };
      }
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

export const testConfig = {
  panelUrl: 'https://panel.test',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  curseforgeApiKey: undefined,
  timeoutMs: 5000,
};
