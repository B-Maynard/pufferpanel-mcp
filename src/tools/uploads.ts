import { z } from 'zod';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PanelError, type PanelClient } from '../panel-client.js';
import { assertIdle, serverPath } from '../operations.js';
import { encodeFilePath } from '../util.js';
import { listUploadable, openFileStream, planUpload, resolveUpload } from '../uploads.js';
import { defineTool, type ToolContext } from './helpers.js';

interface RemoteEntry {
  name: string;
  isFile: boolean;
}

/** Folder listing from the panel. A missing folder counts as empty. */
async function listRemote(client: PanelClient, serverId: string, dir: string): Promise<RemoteEntry[]> {
  const suffix = dir ? `/file/${encodeFilePath(dir)}` : '/file/';
  try {
    // The panel returns a bare array; non-root folders also include a ".." entry.
    const res = await client.request<unknown>('GET', serverPath(serverId, suffix));
    const items = Array.isArray(res) ? res : [];
    return items
      .filter((f): f is { name: string; isFile: boolean } => typeof f?.name === 'string' && f.name !== '..')
      .map((f) => ({ name: f.name, isFile: f.isFile === true }));
  } catch (err) {
    if (err instanceof PanelError && err.status === 404) {
      return [];
    }
    throw err;
  }
}

function joinRemote(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter((p) => p !== '')
    .join('/');
}

const START_FILES = ['server.jar', 'fabric-server-launch.jar', 'run.sh', 'start.sh', 'start.bat', 'run.bat'];

/** Find likely start scripts in a freshly extracted folder (and its only sub-folder, if it has one). */
async function findStartCandidates(
  client: PanelClient,
  serverId: string,
  destination: string,
): Promise<Array<{ path: string; reason: string }>> {
  const candidates: Array<{ path: string; reason: string }> = [];
  const scan = async (dir: string) => {
    const entries = await listRemote(client, serverId, dir);
    for (const e of entries) {
      if (e.isFile && START_FILES.includes(e.name)) {
        candidates.push({ path: joinRemote(dir, e.name), reason: 'common start file' });
      }
    }
    const hasLibraries = entries.some((e) => !e.isFile && e.name === 'libraries');
    if (hasLibraries) {
      candidates.push({ path: joinRemote(dir, 'libraries'), reason: 'Forge/NeoForge layout: the run command is usually @libraries/.../unix_args.txt' });
    }
    return entries;
  };

  const top = await scan(destination);
  const dirs = top.filter((e) => !e.isFile);
  if (top.filter((e) => e.isFile).length === 0 && dirs.length === 1) {
    await scan(joinRemote(destination, dirs[0].name));
  }
  return candidates;
}

export function registerUploadTools(server: McpServer, ctx: ToolContext): void {
  const { client, config } = ctx;

  defineTool(
    server,
    'pp_list_uploads',
    {
      title: 'List uploadable files',
      readOnly: true,
      description:
        'List files in the local upload folder (PUFFERPANEL_UPLOAD_DIR) that pp_upload can send to a server. Pass a relative folder to narrow the list. Use this to find the server pack or mod files the user provided.',
      input: {
        folder: z.string().default('').describe('Relative folder inside the upload directory'),
        limit: z.number().int().min(1).max(1000).default(200),
      },
    },
    async (a) => listUploadable(config, a.folder, a.limit),
  );

  defineTool(
    server,
    'pp_upload',
    {
      title: 'Upload local files to a server',
      destructive: true,
      description:
        'Copy a file or folder from the local upload directory onto the server. Streams the raw bytes, so it works for jars, zips, and other binaries. A folder keeps its structure and lands inside remoteDir under its own name. The server must be stopped. Existing files are not overwritten unless overwrite is true. The whole operation is checked before anything is sent, so a refusal leaves the server unchanged. Use pp_extract_archive afterwards for zip or tar.gz packs.',
      input: {
        serverId: z.string().min(1),
        localPath: z.string().min(1).describe('File or folder, relative to the upload directory (see pp_list_uploads)'),
        remoteDir: z.string().default('').describe('Server folder to copy into. Empty means the server root. A folder is copied in under its own name, like cp -r.'),
        overwrite: z.boolean().default(false).describe('Replace files that already exist on the server'),
      },
    },
    async (a) => {
      await assertIdle(client, a.serverId, 'upload files');
      const source = await resolveUpload(config, a.localPath);
      const plan = await planUpload(source);
      // Like `cp -r`: a folder lands inside remoteDir under its own name; a file lands inside remoteDir.
      const isFolder = (await stat(source)).isDirectory();
      const base = isFolder ? joinRemote(a.remoteDir, path.basename(source)) : joinRemote(a.remoteDir);

      // Map every planned file to its server path, and check for conflicts before writing anything.
      const targets = plan.files.map((f) => ({ ...f, remote: joinRemote(base, f.rel) }));
      const parents = [...new Set(targets.map((t) => joinRemote(path.posix.dirname(t.remote) === '.' ? '' : path.posix.dirname(t.remote))))];
      const existing = new Map<string, RemoteEntry>();
      for (const parent of parents) {
        for (const entry of await listRemote(client, a.serverId, parent)) {
          existing.set(joinRemote(parent, entry.name), entry);
        }
      }
      const conflicts = targets.filter((t) => existing.has(t.remote)).map((t) => t.remote);
      if (conflicts.length && !a.overwrite) {
        const shown = conflicts.slice(0, 10).join(', ');
        throw new Error(
          `${conflicts.length} file(s) already exist on the server and overwrite is false: ${shown}${conflicts.length > 10 ? ', ...' : ''}. Nothing was uploaded.`,
        );
      }
      const folderConflicts = targets.filter((t) => existing.get(t.remote)?.isFile === false).map((t) => t.remote);
      if (folderConflicts.length) {
        throw new Error(`These server paths are folders, so the upload cannot replace them: ${folderConflicts.join(', ')}`);
      }

      // Create folders shallow-first, then stream each file.
      const folders = [base, ...plan.dirs.map((d) => joinRemote(base, d))].filter((d) => d !== '');
      for (const dir of [...new Set(folders)]) {
        await client.request('PUT', serverPath(a.serverId, `/file/${encodeFilePath(dir)}`), {
          query: { folder: 'true' },
        });
      }
      let bytes = 0;
      for (const t of targets) {
        await client.upload(serverPath(a.serverId, `/file/${encodeFilePath(t.remote)}`), () => openFileStream(t.abs));
        bytes += t.size;
      }

      return {
        id: a.serverId,
        uploaded: { files: targets.length, bytes, folders: folders.length },
        remoteDir: base || '/',
        overwritten: a.overwrite ? conflicts.length : 0,
        skippedSymlinks: plan.skippedSymlinks,
      };
    },
  );

  defineTool(
    server,
    'pp_extract_archive',
    {
      title: 'Extract archive on server',
      destructive: true,
      description:
        'Extract a zip or tar.gz that is already on the server. Files with the same names are replaced. The server must be stopped. Returns the top-level result and any likely start files, so you can set run.command with pp_update_definition. Set deleteArchive to remove the archive afterwards.',
      input: {
        serverId: z.string().min(1),
        path: z.string().min(1).describe('Archive path on the server, e.g. "pack.zip"'),
        destination: z.string().default('').describe('Folder to extract into. Empty means the server root.'),
        deleteArchive: z.boolean().default(false),
      },
    },
    async (a) => {
      await assertIdle(client, a.serverId, 'extract an archive');
      const dest = joinRemote(a.destination);
      await client.request('POST', serverPath(a.serverId, `/extract/${encodeFilePath(a.path)}`), {
        query: { destination: dest || '/' },
      });
      const listing = (await listRemote(client, a.serverId, dest)).map((e) => (e.isFile ? e.name : `${e.name}/`));
      const startCandidates = await findStartCandidates(client, a.serverId, dest);
      if (a.deleteArchive) {
        await client.request('DELETE', serverPath(a.serverId, `/file/${encodeFilePath(a.path)}`));
      }
      return {
        id: a.serverId,
        extractedTo: dest || '/',
        contents: listing,
        startCandidates,
        archiveDeleted: a.deleteArchive,
      };
    },
  );
}
