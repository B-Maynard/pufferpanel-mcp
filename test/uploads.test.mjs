import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createFakePanel } from './fake-panel.mjs';
import { connect, testConfig } from './harness.mjs';

let root;
let outsideDir;
let binaryJar;
const serverPaths = (id) => `/api/servers/${id}/file/`;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'pp-uploads-'));
  outsideDir = await mkdtemp(path.join(os.tmpdir(), 'pp-outside-'));
  await writeFile(path.join(outsideDir, 'secret.txt'), 'do not upload');
  await mkdir(path.join(root, 'pack', 'mods'), { recursive: true });
  await mkdir(path.join(root, 'pack', 'config'), { recursive: true });
  binaryJar = randomBytes(4096);
  await writeFile(path.join(root, 'pack', 'mods', 'mod.jar'), binaryJar);
  await writeFile(path.join(root, 'pack', 'config', 'a.cfg'), 'x=1\n');
  await writeFile(path.join(root, 'pack', 'run.sh'), 'echo hi\n');
  await writeFile(path.join(root, 'server.jar'), randomBytes(1000));
  await symlink(path.join(outsideDir, 'secret.txt'), path.join(root, 'pack', 'escape-link.txt'));
  await symlink(path.join(outsideDir, 'secret.txt'), path.join(root, 'linked.txt'));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

function cfg(overrides = {}) {
  return { ...testConfig, uploadDir: root, ...overrides };
}

describe('uploads', () => {
  test('are disabled unless PUFFERPANEL_UPLOAD_DIR is set', async () => {
    const fake = createFakePanel();
    fake.makeServer('u0');
    const mcp = await connect({ ...testConfig, uploadDir: undefined }, fake.fetch);
    try {
      const res = await mcp.call('pp_upload', { serverId: 'u0', localPath: 'server.jar' });
      assert.equal(res.isError, true);
      assert.match(res.text, /PUFFERPANEL_UPLOAD_DIR/);
      assert.equal((await mcp.call('pp_list_uploads', {})).isError, true);
    } finally {
      await mcp.close();
    }
  });

  test('list shows regular files and skips symlinks', async () => {
    const mcp = await connect(cfg(), createFakePanel().fetch);
    try {
      const res = await mcp.call('pp_list_uploads', { folder: 'pack' });
      const names = res.files.map((f) => f.path).sort();
      assert.deepEqual(names, ['pack/config/a.cfg', 'pack/mods/mod.jar', 'pack/run.sh']);
      assert.equal(res.skippedSymlinks, 1);
    } finally {
      await mcp.close();
    }
  });

  test('refuses paths that escape the upload folder, including via symlinks', async () => {
    const fake = createFakePanel();
    fake.makeServer('u1');
    const mcp = await connect(cfg(), fake.fetch);
    try {
      const dotdot = await mcp.call('pp_upload', { serverId: 'u1', localPath: '../' + path.basename(outsideDir) + '/secret.txt' });
      assert.equal(dotdot.isError, true);
      assert.match(dotdot.text, /outside PUFFERPANEL_UPLOAD_DIR/);

      const absolute = await mcp.call('pp_upload', { serverId: 'u1', localPath: path.join(outsideDir, 'secret.txt') });
      assert.equal(absolute.isError, true);
      assert.match(absolute.text, /outside/);

      const link = await mcp.call('pp_upload', { serverId: 'u1', localPath: 'linked.txt' });
      assert.equal(link.isError, true);
      assert.match(link.text, /outside/);

      assert.ok(!fake.state.calls.some((c) => c.method === 'PUT' && c.path.includes('/file/')), 'nothing may be sent');
    } finally {
      await mcp.close();
    }
  });

  test('refuses to upload while the server is running', async () => {
    const fake = createFakePanel();
    fake.makeServer('u2', { status: { running: true, installing: false } });
    const mcp = await connect(cfg(), fake.fetch);
    try {
      const res = await mcp.call('pp_upload', { serverId: 'u2', localPath: 'server.jar' });
      assert.equal(res.isError, true);
      assert.match(res.text, /Stop it first/);
    } finally {
      await mcp.close();
    }
  });

  test('uploads a single binary file byte-for-byte into the remote folder', async () => {
    const fake = createFakePanel();
    fake.makeServer('u3');
    const mcp = await connect(cfg(), fake.fetch);
    try {
      const res = await mcp.call('pp_upload', { serverId: 'u3', localPath: 'pack/mods/mod.jar', remoteDir: 'mods' });
      assert.equal(res.uploaded.files, 1);
      const stored = fake.state.servers.get('u3').files['mods/mod.jar'];
      assert.ok(Buffer.isBuffer(stored) && stored.equals(binaryJar), 'bytes must match exactly');
    } finally {
      await mcp.close();
    }
  });

  test('uploads a folder with its structure and skips symlinks', async () => {
    const fake = createFakePanel();
    fake.makeServer('u4');
    const mcp = await connect(cfg(), fake.fetch);
    try {
      const res = await mcp.call('pp_upload', { serverId: 'u4', localPath: 'pack', remoteDir: 'packs' });
      assert.equal(res.uploaded.files, 3);
      assert.equal(res.skippedSymlinks, 1);
      assert.equal(res.remoteDir, 'packs/pack');
      const files = fake.state.servers.get('u4').files;
      assert.equal(files['packs/pack/run.sh'].toString(), 'echo hi\n');
      assert.equal(files['packs/pack/config/a.cfg'].toString(), 'x=1\n');
      assert.ok(files['packs/pack/mods/mod.jar'].equals(binaryJar));
      assert.ok(!Object.keys(files).some((k) => k.includes('escape-link')), 'symlink target must not be uploaded');
      const folders = fake.state.calls.filter((c) => c.method === 'PUT' && 'folder' in c.query).map((c) => c.path);
      assert.ok(folders.includes('/api/servers/u4/file/packs/pack'), 'base folder must be created');
      assert.ok(folders.includes('/api/servers/u4/file/packs/pack/mods'));
    } finally {
      await mcp.close();
    }
  });

  test('will not overwrite existing files unless asked, and checks before writing', async () => {
    const fake = createFakePanel();
    const s = fake.makeServer('u5');
    s.files = { 'pack/run.sh': Buffer.from('old') };
    const mcp = await connect(cfg(), fake.fetch);
    try {
      fake.state.calls.length = 0;
      const refused = await mcp.call('pp_upload', { serverId: 'u5', localPath: 'pack', remoteDir: '' });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /already exist.*pack\/run\.sh/);
      assert.ok(!fake.state.calls.some((c) => c.method === 'PUT' && c.path.includes('/file/')), 'nothing may be written on refusal');
      assert.equal(s.files['pack/run.sh'].toString(), 'old');

      const done = await mcp.call('pp_upload', { serverId: 'u5', localPath: 'pack', remoteDir: '', overwrite: true });
      assert.equal(done.overwritten, 1);
      assert.equal(s.files['pack/run.sh'].toString(), 'echo hi\n');
    } finally {
      await mcp.close();
    }
  });

  test('extract sends the destination, reports start-file candidates, and can delete the archive', async () => {
    const fake = createFakePanel();
    const s = fake.makeServer('x1');
    s.files = { 'pack.zip': Buffer.from('zipbytes') };
    const mcp = await connect(cfg(), fake.fetch);
    try {
      const res = await mcp.call('pp_extract_archive', { serverId: 'x1', path: 'pack.zip', destination: 'world-pack', deleteArchive: true });
      assert.deepEqual(fake.state.extracts, [{ archive: 'pack.zip', dest: 'world-pack' }]);
      assert.ok(res.startCandidates.some((c) => c.path === 'world-pack/run.sh'));
      assert.ok(res.contents.includes('run.sh'));
      assert.equal(res.archiveDeleted, true);
      assert.ok(!('pack.zip' in s.files), 'archive should be deleted');
    } finally {
      await mcp.close();
    }
  });

  test('extract keeps the archive by default and refuses while running', async () => {
    const fake = createFakePanel();
    const s = fake.makeServer('x2');
    s.files = { 'pack.tar.gz': Buffer.from('tgz') };
    const mcp = await connect(cfg(), fake.fetch);
    try {
      const res = await mcp.call('pp_extract_archive', { serverId: 'x2', path: 'pack.tar.gz' });
      assert.equal(res.archiveDeleted, false);
      assert.ok('pack.tar.gz' in s.files);
      s.status.running = true;
      const refused = await mcp.call('pp_extract_archive', { serverId: 'x2', path: 'pack.tar.gz' });
      assert.equal(refused.isError, true);
    } finally {
      await mcp.close();
    }
  });
});
