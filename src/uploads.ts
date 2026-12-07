import { createReadStream, type Stats } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Config } from './config.js';

/** Hard cap on the number of files in one upload, to keep planning and conflict checks bounded. */
export const MAX_UPLOAD_FILES = 20_000;

export interface LocalFile {
  /** Path relative to the upload root, using forward slashes. */
  rel: string;
  /** Absolute, resolved path on disk. */
  abs: string;
  size: number;
}

export interface LocalTree {
  /** Relative directory paths, parents before children. */
  dirs: string[];
  files: LocalFile[];
  /** Symlinks are never followed, so they are counted and skipped. */
  skippedSymlinks: number;
  totalBytes: number;
}

function requireUploadDir(config: Config): string {
  if (!config.uploadDir) {
    throw new Error(
      'Local uploads are disabled. Set PUFFERPANEL_UPLOAD_DIR to the folder the agent may upload from.',
    );
  }
  return config.uploadDir;
}

/** Real path of the upload root. Fails clearly if the folder does not exist. */
export async function uploadRoot(config: Config): Promise<string> {
  const dir = requireUploadDir(config);
  try {
    const real = await realpath(dir);
    const info = await stat(real);
    if (!info.isDirectory()) {
      throw new Error(`PUFFERPANEL_UPLOAD_DIR is not a directory: ${dir}`);
    }
    return real;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('PUFFERPANEL_UPLOAD_DIR')) {
      throw err;
    }
    throw new Error(`PUFFERPANEL_UPLOAD_DIR does not exist or is not readable: ${dir}`);
  }
}

/**
 * Resolve a path the agent gave us to a real file or folder inside the upload root.
 * Rejects anything that escapes the root, including through symlinks.
 */
export async function resolveUpload(config: Config, requested: string): Promise<string> {
  const root = await uploadRoot(config);
  const candidate = path.resolve(root, requested.trim() === '' ? '.' : requested);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new Error(`No such file or folder in the upload directory: ${requested}`);
  }
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error(`Refusing to upload ${requested}: it is outside PUFFERPANEL_UPLOAD_DIR`);
  }
  return real;
}

/**
 * Walk a local file or folder into a flat plan. Paths in the plan are relative to `source` (for a
 * single file, its base name). Enforces the file-count cap.
 */
export async function planUpload(source: string): Promise<LocalTree> {
  const info = await stat(source);
  const tree: LocalTree = { dirs: [], files: [], skippedSymlinks: 0, totalBytes: 0 };

  const addFile = (abs: string, size: number) => {
    const rel = abs === source ? path.basename(source) : relative(source, abs);
    tree.files.push({ rel, abs, size });
    tree.totalBytes += size;
    if (tree.files.length > MAX_UPLOAD_FILES) {
      throw new Error(`This upload has more than ${MAX_UPLOAD_FILES} files. Upload an archive instead.`);
    }
  };

  if (info.isFile()) {
    addFile(source, info.size);
    return tree;
  }
  if (!info.isDirectory()) {
    throw new Error(`${path.basename(source)} is neither a file nor a folder`);
  }

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const meta: Stats = await lstat(abs);
      if (meta.isSymbolicLink()) {
        tree.skippedSymlinks += 1;
      } else if (meta.isDirectory()) {
        tree.dirs.push(relative(source, abs));
        await walk(abs);
      } else if (meta.isFile()) {
        addFile(abs, meta.size);
      }
    }
  };
  await walk(source);
  tree.dirs = [...new Set(tree.dirs)].filter((d) => d !== '').sort(depthFirst);
  return tree;
}

/** Shallow-first ordering, so parent folders are created before their children. */
function depthFirst(a: string, b: string): number {
  const da = a.split('/').length;
  const db = b.split('/').length;
  return da !== db ? da - db : a.localeCompare(b);
}

/** Open a local file as a web stream, for streaming to the panel without buffering it. */
export function openFileStream(abs: string): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(abs)) as ReadableStream<Uint8Array>;
}

/** List uploadable files under a relative folder, for discovery. */
export async function listUploadable(
  config: Config,
  relFolder: string,
  limit: number,
): Promise<{ root: string; files: Array<{ path: string; size: number }>; truncated: boolean; skippedSymlinks: number }> {
  const root = await uploadRoot(config);
  const start = await resolveUpload(config, relFolder);
  const info = await stat(start);
  if (!info.isDirectory()) {
    throw new Error(`${relFolder} is not a folder in the upload directory`);
  }
  const files: Array<{ path: string; size: number }> = [];
  let skippedSymlinks = 0;
  let truncated = false;

  const walk = async (dir: string): Promise<void> => {
    if (truncated) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      const abs = path.join(dir, entry.name);
      const meta = await lstat(abs);
      if (meta.isSymbolicLink()) {
        skippedSymlinks += 1;
      } else if (meta.isDirectory()) {
        await walk(abs);
      } else if (meta.isFile()) {
        if (files.length >= limit) {
          truncated = true;
          return;
        }
        files.push({ path: relative(root, abs), size: meta.size });
      }
    }
  };
  await walk(start);
  return { root: relative(root, start) || '.', files, truncated, skippedSymlinks };
}

function relative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

