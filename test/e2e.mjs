// End-to-end test: launches the built MCP server over stdio (as an agent would)
// and drives a live PufferPanel. Requires a running panel plus an OAuth client:
//   PP_E2E_URL, PP_E2E_CLIENT_ID, PP_E2E_CLIENT_SECRET
//   PP_E2E_USER_EMAIL (an existing second panel user, for access-grant tests)
// Creates and deletes its own servers and templates.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

// Local upload folder for the upload steps: a pack folder and a tar.gz pack.
const uploadDir = mkdtempSync(path.join(os.tmpdir(), 'pp-e2e-uploads-'));
mkdirSync(path.join(uploadDir, 'pack', 'mods'), { recursive: true });
mkdirSync(path.join(uploadDir, 'pack', 'config'), { recursive: true });
writeFileSync(path.join(uploadDir, 'pack', 'run.sh'), 'echo pack-folder\n');
writeFileSync(path.join(uploadDir, 'pack', 'mods', 'mod.jar'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 255, 128, 1]));
writeFileSync(path.join(uploadDir, 'pack', 'config', 'a.cfg'), 'x=1\n');
const tgzSrc = mkdtempSync(path.join(os.tmpdir(), 'pp-e2e-tgz-'));
mkdirSync(path.join(tgzSrc, 'modpack', 'mods'), { recursive: true });
writeFileSync(path.join(tgzSrc, 'modpack', 'run.sh'), 'while read line; do echo "got:$line"; if [ "$line" = "stop" ]; then exit 0; fi; done\n');
writeFileSync(path.join(tgzSrc, 'modpack', 'mods', 'x.jar'), 'jar');
execFileSync('tar', ['-czf', path.join(uploadDir, 'pack2.tar.gz'), '-C', tgzSrc, 'modpack']);

// A zip with the start script at its root, and a 16 MB binary to check streaming.
mkdirSync(path.join(tgzSrc, 'zipsrc'), { recursive: true });
writeFileSync(path.join(tgzSrc, 'zipsrc', 'run.sh'), 'echo zipped\n');
execFileSync('python3', ['-I', '-c', `import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.write(sys.argv[2],'run.sh'); z.close()`, path.join(uploadDir, 'pack3.zip'), path.join(tgzSrc, 'zipsrc', 'run.sh')]);
writeFileSync(path.join(uploadDir, 'bigblob.bin'), Buffer.alloc(16 * 1024 * 1024, 7));

const env = {
  PUFFERPANEL_URL: required('PP_E2E_URL'),
  PUFFERPANEL_UPLOAD_DIR: uploadDir,
  PUFFERPANEL_CLIENT_ID: required('PP_E2E_CLIENT_ID'),
  PUFFERPANEL_CLIENT_SECRET: required('PP_E2E_CLIENT_SECRET'),
  PATH: process.env.PATH,
  HOME: process.env.HOME,
};
if (process.env.PP_E2E_CF_KEY) env.CURSEFORGE_API_KEY = process.env.PP_E2E_CF_KEY;
const userEmail = required('PP_E2E_USER_EMAIL');

function required(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`missing ${name}`);
    process.exit(2);
  }
  return v;
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, '..', 'dist', 'index.js')],
  env,
  stderr: 'inherit',
});
const mcp = new Client({ name: 'e2e', version: '0.0.0' });
await mcp.connect(transport);

async function call(name, args = {}) {
  const res = await mcp.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? '';
  if (res.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function callExpectError(name, args, pattern) {
  const res = await mcp.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? '';
  assert.equal(res.isError, true, `${name} should have failed`);
  assert.match(text, pattern);
  return text;
}

async function waitFor(label, fn, timeoutMs = 30000, everyMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last.ok) return last.value;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`timed out waiting for ${label}; last: ${JSON.stringify(last)}`);
}

// Admin token and local templates, set up directly via the API.
const cfg = { url: env.PUFFERPANEL_URL };
async function adminToken() {
  const res = await fetch(`${cfg.url}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.PUFFERPANEL_CLIENT_ID, client_secret: env.PUFFERPANEL_CLIENT_SECRET }),
  });
  return (await res.json()).access_token;
}
async function putTemplate(token, name, body) {
  const res = await fetch(`${cfg.url}/api/templates/0/${name}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.ok(res.ok, `template ${name}: HTTP ${res.status}`);
}

const token = await adminToken();
await putTemplate(token, 'mcp-e2e-generic', {
  type: 'generic',
  display: 'MCP e2e generic',
  data: {
    memory: { type: 'integer', value: 512, display: 'Memory', desc: 'MB', required: true, userEdit: true },
    port: { type: 'integer', value: 25570, display: 'Port', desc: 'port', required: true, userEdit: false },
    ip: { type: 'string', value: '0.0.0.0', display: 'IP', desc: 'ip', required: true, userEdit: false },
  },
  install: [
    { type: 'writefile', text: 'installed\n', target: 'installed.txt' },
    // A tiny stdin-driven process: echoes each line and exits on "stop", so graceful stop can be tested.
    {
      type: 'writefile',
      target: 'run.sh',
      text: 'while read line; do echo "got:$line"; if [ "$line" = "stop" ]; then exit 0; fi; done\n',
    },
  ],
  run: { command: 'sh run.sh', stop: 'stop', stdin: { type: 'stdin' }, autostart: false, autorecover: false, autorestart: false },
  environment: { type: 'host' },
  supportedEnvironments: [{ type: 'host' }],
  requirements: {},
});
await putTemplate(token, 'mcp-e2e-modpack', {
  type: 'minecraft-java',
  display: 'MCP e2e modpack',
  data: {
    projectId: { type: 'integer', value: 0, display: 'Project', desc: 'p', required: true, userEdit: false },
    fileId: { type: 'integer', value: 0, display: 'File', desc: 'f', required: true, userEdit: false },
    memory: { type: 'integer', value: 2048, display: 'Memory', desc: 'MB', required: true, userEdit: true },
  },
  install: [{ type: 'curseforge', projectId: '${projectId}', fileId: '${fileId}' }],
  run: { command: 'cat', stdin: { type: 'stdin' }, autostart: false, autorecover: false, autorestart: false },
  environment: { type: 'host' },
  supportedEnvironments: [{ type: 'host' }],
  requirements: {},
});

let failures = 0;
const results = [];
async function step(label, fn) {
  try {
    await fn();
    results.push(`  ok    ${label}`);
    console.log(`ok    ${label}`);
  } catch (err) {
    failures += 1;
    results.push(`  FAIL  ${label}: ${err.message}`);
    console.log(`FAIL  ${label}\n      ${err.message.split('\n').join('\n      ')}`);
  }
}

let serverId;
let modpackId;
const created = [];
try {
  await step('lists the full tool set', async () => {
    const { tools } = await mcp.listTools();
    assert.ok(tools.length >= 25, `only ${tools.length} tools`);
  });

  await step('lists nodes, including LocalNode (id 0)', async () => {
    const nodes = await call('pp_list_nodes');
    assert.ok(nodes.some((n) => n.id === 0), JSON.stringify(nodes));
  });

  await step('creates a server from a template and installs it', async () => {
    const res = await call('pp_create_server', {
      name: 'E2E Generic', nodeId: 0, templateName: 'mcp-e2e-generic',
      variables: { memory: 768 }, users: [], install: true, waitSeconds: 60,
    });
    serverId = res.id;
    created.push(serverId);
    assert.equal(res.install.state, 'installed', JSON.stringify(res.install));
    const files = await call('pp_list_files', { serverId });
    assert.ok(JSON.stringify(files).includes('installed.txt'), `files: ${JSON.stringify(files)}`);
  });

  await step('reads server, definition, and variables', async () => {
    const srv = await call('pp_get_server', { serverId });
    assert.equal(srv.server.name, 'E2E Generic');
    const def = await call('pp_get_definition', { serverId });
    assert.equal(def.type, 'generic');
    const vars = await call('pp_get_variables', { serverId });
    assert.equal(vars.memory.value, 768);
  });

  await step('changes a variable with pp_set_variables', async () => {
    await call('pp_set_variables', { serverId, values: { memory: 1024 } });
    const vars = await call('pp_get_variables', { serverId });
    assert.equal(vars.memory.value, 1024);
  });

  await step('deep-merges a definition change while stopped', async () => {
    await call('pp_update_definition', { serverId, changes: { run: { autostart: true } } });
    const def = await call('pp_get_definition', { serverId });
    assert.equal(def.run.autostart, true);
    assert.equal(def.run.command, 'sh run.sh', 'unrelated run fields must be kept');
    await call('pp_update_definition', { serverId, changes: { run: { autostart: false } } });
  });

  await step('writes and reads back a config file in a new folder', async () => {
    await call('pp_write_file', { serverId, path: 'config/app.properties', content: 'motd=hello\nmax=5\n', createDirs: true });
    const read = await call('pp_read_file', { serverId, path: 'config/app.properties' });
    assert.equal(read.content, 'motd=hello\nmax=5\n');
  });

  await step('starts the server and it reports running', async () => {
    await call('pp_power', { serverId, action: 'start' });
    await waitFor('running', async () => {
      const s = await call('pp_get_server_status', { serverId });
      return { ok: s.running === true, value: s, s };
    });
  });

  await step('refuses definition edits while running', async () => {
    await callExpectError('pp_update_definition', { serverId, changes: { run: { autostart: true } } }, /Stop it first/);
  });

  await step('sends a command and sees it on the console', async () => {
    await call('pp_send_command', { serverId, command: 'hello-from-mcp' });
    const found = await waitFor('console echo', async () => {
      const c = await call('pp_read_console', { serverId, tail: 50 });
      const hit = c.lines.some((l) => l.includes('hello-from-mcp'));
      return { ok: hit, value: true, c };
    });
    assert.equal(found, true);
  });

  await step('stops the server', async () => {
    await call('pp_power', { serverId, action: 'stop' });
    await waitFor('stopped', async () => {
      const s = await call('pp_get_server_status', { serverId });
      return { ok: s.running === false, value: true, s };
    });
  });

  await step('backs up, lists, and renames', async () => {
    await call('pp_create_backup', { serverId, name: 'e2e-backup-1' });
    const backups = await call('pp_list_backups', { serverId });
    assert.ok(JSON.stringify(backups).includes('e2e-backup-1'), JSON.stringify(backups));
    await call('pp_rename_server', { serverId, name: 'E2E Renamed' });
    const srv = await call('pp_get_server', { serverId });
    assert.equal(srv.server.name, 'E2E Renamed');
  });

  await step('grants, lists, and removes a user on the server', async () => {
    await call('pp_set_server_user', { serverId, email: userEmail, scopes: ['server.view', 'server.console'] });
    const users = await call('pp_list_server_users', { serverId });
    assert.ok(JSON.stringify(users).includes(userEmail), JSON.stringify(users));
    await callExpectError('pp_remove_server_user', { serverId, email: userEmail, confirm: false }, /confirm: true/);
    await call('pp_remove_server_user', { serverId, email: userEmail, confirm: true });
    const after = await call('pp_list_server_users', { serverId });
    assert.ok(!JSON.stringify(after).includes(userEmail), 'user should be gone');
  });

  await step('refuses destructive file delete without confirm', async () => {
    await callExpectError('pp_delete_file', { serverId, path: 'config/app.properties', confirm: false }, /confirm: true/);
    const read = await call('pp_read_file', { serverId, path: 'config/app.properties' });
    assert.ok(read.content.includes('motd'));
  });

  await step('uploads a folder, refuses to overwrite, then uploads and extracts a tar.gz pack that runs', async () => {
    const up = await call('pp_create_server', { name: 'E2E Upload', nodeId: 0, templateName: 'mcp-e2e-generic', variables: {}, install: false });
    const uid = up.id;
    created.push(uid);

    const listed = await call('pp_list_uploads', {});
    assert.ok(listed.files.some((f) => f.path === 'pack2.tar.gz'), JSON.stringify(listed));

    const folder = await call('pp_upload', { serverId: uid, localPath: 'pack', remoteDir: '' });
    assert.equal(folder.uploaded.files, 3, JSON.stringify(folder));
    const rootList = await call('pp_list_files', { serverId: uid, path: '' });
    assert.ok(JSON.stringify(rootList).includes('"pack"'), 'pack folder should exist on server');
    const binary = await call('pp_read_file', { serverId: uid, path: 'pack/config/a.cfg' });
    assert.equal(binary.content, 'x=1\n');

    await callExpectError('pp_upload', { serverId: uid, localPath: 'pack', remoteDir: '' }, /already exist/);

    await call('pp_upload', { serverId: uid, localPath: 'pack2.tar.gz', remoteDir: '' });
    const big = await call('pp_upload', { serverId: uid, localPath: 'bigblob.bin', remoteDir: 'blobs' });
    assert.equal(big.uploaded.bytes, 16 * 1024 * 1024);
    const blobs = await call('pp_list_files', { serverId: uid, path: 'blobs' });
    assert.equal(blobs.find((f) => f.name === 'bigblob.bin').size, 16 * 1024 * 1024, 'server copy must be complete');
    await call('pp_upload', { serverId: uid, localPath: 'pack3.zip', remoteDir: '' });
    const zipEx = await call('pp_extract_archive', { serverId: uid, path: 'pack3.zip', destination: 'zipped', deleteArchive: true });
    assert.ok(zipEx.startCandidates.some((c) => c.path === 'zipped/run.sh'), JSON.stringify(zipEx));
    const ex = await call('pp_extract_archive', { serverId: uid, path: 'pack2.tar.gz', destination: 'extracted', deleteArchive: true });
    const start = ex.startCandidates.find((c) => c.path.endsWith('run.sh'));
    assert.ok(start, JSON.stringify(ex));
    assert.equal(start.path, 'extracted/modpack/run.sh');

    await call('pp_update_definition', { serverId: uid, changes: { run: { command: `sh ${start.path}` } } });
    await call('pp_power', { serverId: uid, action: 'start' });
    await waitFor('running', async () => {
      const s = await call('pp_get_server_status', { serverId: uid });
      return { ok: s.running === true, value: true, s };
    });
    await call('pp_send_command', { serverId: uid, command: 'from-uploaded-pack' });
    await waitFor('uploaded script output', async () => {
      const c = await call('pp_read_console', { serverId: uid, tail: 100 });
      return { ok: c.lines.some((l) => l.includes('got:from-uploaded-pack')), value: true, c };
    });
    await call('pp_power', { serverId: uid, action: 'stop' });
    await waitFor('stopped', async () => {
      const s = await call('pp_get_server_status', { serverId: uid });
      return { ok: s.running === false, value: true, s };
    });
    const after = await call('pp_list_files', { serverId: uid, path: '' });
    assert.ok(!JSON.stringify(after).includes('pack2.tar.gz'), 'archive should have been deleted');
    await call('pp_delete_server', { serverId: uid, confirm: true });
    created.splice(created.indexOf(uid), 1);
  });

  await step('creates a modpack server and reads its modpack', async () => {
    const res = await call('pp_create_server', {
      name: 'E2E Modpack', nodeId: 0, templateName: 'mcp-e2e-modpack',
      variables: { projectId: 123, fileId: 456 }, install: false,
    });
    modpackId = res.id;
    created.push(modpackId);
    const mp = await call('pp_get_modpack', { serverId: modpackId });
    assert.equal(mp.isModpackServer, true);
    assert.equal(mp.projectId, 123);
    assert.equal(mp.fileId, 456);
  });

  await step('pp_set_modpack saves the new version, backs up first, and reports a failed install without a CurseForge key', async () => {
    const res = await call('pp_set_modpack', {
      serverId: modpackId, projectId: 124, fileId: 0, backup: true, install: true, waitSeconds: 60,
    });
    assert.equal(res.previous.projectId, 123);
    assert.equal(res.modpack.projectId, 124);
    assert.match(res.backup, /^pre-modpack-124-/);
    assert.ok(res.warnings?.length, 'should warn that fileId 0 was not checked');
    const after = await call('pp_get_modpack', { serverId: modpackId });
    assert.equal(after.projectId, 124);
    assert.equal(after.fileId, 0);
    assert.equal(res.install.state, 'failed', JSON.stringify(res.install));
    const bk = await call('pp_list_backups', { serverId: modpackId });
    assert.ok(JSON.stringify(bk).includes(res.backup), 'backup should exist');
  });

  await step('pp_set_modpack refuses a non-modpack server', async () => {
    await callExpectError('pp_set_modpack', { serverId, projectId: 1, fileId: 0, install: false, backup: false }, /not a modpack server/);
  });

  await step('deletes servers only with confirm: true', async () => {
    await callExpectError('pp_delete_server', { serverId: modpackId, confirm: false }, /confirm: true/);
    await call('pp_delete_server', { serverId: modpackId, confirm: true });
    created.splice(created.indexOf(modpackId), 1);
    await callExpectError('pp_get_server', { serverId: modpackId }, /404|not found/i);
  });

  await step('returns a readable error for an unknown server', async () => {
    await callExpectError('pp_get_server', { serverId: 'nope0000' }, /HTTP 404/);
  });
} finally {
  rmSync(uploadDir, { recursive: true, force: true });
  rmSync(tgzSrc, { recursive: true, force: true });
  for (const id of created) {
    try {
      await mcp.callTool({ name: 'pp_delete_server', arguments: { serverId: id, confirm: true } });
    } catch {
      /* best effort cleanup */
    }
  }
  await mcp.close();
}

console.log(`\n${results.length - failures}/${results.length} steps passed`);
process.exit(failures ? 1 : 0);
