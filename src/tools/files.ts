import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { encodeFilePath } from '../util.js';
import { serverPath } from '../operations.js';
import { defineTool, requireConfirm, type ToolContext } from './helpers.js';

const serverId = z.string().min(1).describe('Server ID');
const MAX_READ_BYTES = 200_000;

export function registerFileTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(
    server,
    'pp_list_files',
    {
      title: 'List server files',
      readOnly: true,
      description: 'List files and folders inside a server\'s directory. Path is relative to the server root; omit it for the root.',
      input: {
        serverId,
        path: z.string().default('').describe('Directory path, e.g. "config" or "mods"'),
      },
    },
    async (a) => {
      const suffix = a.path ? `/file/${encodeFilePath(a.path)}` : '/file/';
      return client.request('GET', serverPath(a.serverId, suffix));
    },
  );

  defineTool(
    server,
    'pp_read_file',
    {
      title: 'Read server file',
      readOnly: true,
      description:
        'Read a text file from a server, e.g. server.properties or a config file. Large or binary files are refused. Read the file before editing it with pp_write_file.',
      input: {
        serverId,
        path: z.string().min(1),
        maxBytes: z.number().int().min(1).max(MAX_READ_BYTES).default(MAX_READ_BYTES),
      },
    },
    async (a) => {
      const text = await client.request<string>('GET', serverPath(a.serverId, `/file/${encodeFilePath(a.path)}`), {
        expect: 'text',
      });
      if (text.slice(0, 8000).includes('\u0000')) {
        throw new Error(`${a.path} looks like a binary file, so it cannot be shown as text`);
      }
      const bytes = Buffer.byteLength(text, 'utf8');
      const clipped = bytes > a.maxBytes ? Buffer.from(text, 'utf8').subarray(0, a.maxBytes).toString('utf8') : text;
      return {
        id: a.serverId,
        path: a.path,
        bytes,
        truncated: bytes > a.maxBytes,
        content: clipped,
        lines: clipped.split(/\r?\n/).length,
      };
    },
  );

  defineTool(
    server,
    'pp_write_file',
    {
      title: 'Write server file',
      destructive: true,
      description:
        'Create or overwrite a text file on a server. The whole file is replaced, so read it first and keep the parts you do not change. Set createDirs=true to make missing parent folders.',
      input: {
        serverId,
        path: z.string().min(1),
        content: z.string().max(5_000_000),
        createDirs: z.boolean().default(false),
      },
    },
    async (a) => {
      if (a.createDirs) {
        const parts = a.path.split('/').slice(0, -1);
        if (parts.length) {
          await client.request('PUT', serverPath(a.serverId, `/file/${encodeFilePath(parts.join('/'))}`), {
            // The panel ignores the query when its value is empty, so send a real value.
            query: { folder: 'true' },
          });
        }
      }
      await client.request('PUT', serverPath(a.serverId, `/file/${encodeFilePath(a.path)}`), { text: a.content });
      return { id: a.serverId, path: a.path, bytes: Buffer.byteLength(a.content, 'utf8'), written: true };
    },
  );

  defineTool(
    server,
    'pp_delete_file',
    {
      title: 'Delete server file or folder',
      destructive: true,
      description:
        'Delete a file or folder on a server. Folders are deleted recursively. Requires confirm: true, and the user should agree first.',
      input: {
        serverId,
        path: z.string().min(1),
        confirm: z.boolean().describe('Must be true'),
      },
    },
    async (a) => {
      requireConfirm(a.confirm, `delete ${a.path} on server ${a.serverId}`);
      await client.request('DELETE', serverPath(a.serverId, `/file/${encodeFilePath(a.path)}`));
      return { id: a.serverId, path: a.path, deleted: true };
    },
  );
}
