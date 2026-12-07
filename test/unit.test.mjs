import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePanel, CLIENT_ID, CLIENT_SECRET } from './fake-panel.mjs';
import { connect, testConfig } from './harness.mjs';
import { loadConfig, ConfigError } from '../dist/config.js';
import { deepMerge, encodeFilePath, tailLines } from '../dist/util.js';

const CF_FIXTURE = {
  mods: {
    100: { id: 100, name: 'Test Pack', slug: 'test-pack', summary: 'A pack', downloadCount: 42, links: { websiteUrl: 'https://example.test/pack' } },
  },
  files: {
    100: [
      { id: 2000, displayName: 'v1', fileName: 'v1.zip', releaseType: 1, fileDate: '2026-01-01T00:00:00Z', gameVersions: ['1.21'], fileStatus: 4, downloadUrl: 'https://cdn.test/1' },
      { id: 2001, displayName: 'v2', fileName: 'v2.zip', releaseType: 1, fileDate: '2026-02-01T00:00:00Z', gameVersions: ['1.21'], fileStatus: 4, downloadUrl: 'https://cdn.test/2' },
      { id: 2002, displayName: 'v3-beta', fileName: 'v3.zip', releaseType: 2, fileDate: '2026-03-01T00:00:00Z', gameVersions: ['1.21'], fileStatus: 4, downloadUrl: 'https://cdn.test/3' },
      { id: 2003, displayName: 'v4-blocked', fileName: 'v4.zip', releaseType: 1, fileDate: '2026-04-01T00:00:00Z', gameVersions: ['1.21'], fileStatus: 4, downloadUrl: null },
    ],
  },
};

const MODPACK_DEFINITION = {
  type: 'minecraft-java',
  install: [
    { type: 'javadl', version: '17' },
    { type: 'curseforge', projectId: '${projectId}', fileId: '${fileId}' },
  ],
  run: { command: 'cat', autostart: false, autorecover: false, autorestart: false },
  environment: { type: 'host' },
};

function setupModpackServer(fake, id = 'mp1', { running = false, data } = {}) {
  return fake.makeServer(id, {
    definition: structuredClone(MODPACK_DEFINITION),
    status: { running, installing: false },
    data: data ?? {
      memory: { type: 'integer', value: 4096 },
      projectId: { type: 'integer', value: 100 },
      fileId: { type: 'integer', value: 2000 },
    },
  });
}

describe('config', () => {
  test('requires URL and credentials', () => {
    assert.throws(() => loadConfig({}), ConfigError);
    assert.throws(() => loadConfig({ PUFFERPANEL_URL: 'https://p.test' }), /PUFFERPANEL_CLIENT_ID/);
  });

  test('rejects non-http URLs and strips trailing slashes', () => {
    assert.throws(() => loadConfig({ PUFFERPANEL_URL: 'ftp://x', PUFFERPANEL_CLIENT_ID: 'a', PUFFERPANEL_CLIENT_SECRET: 'b' }), /http/);
    const cfg = loadConfig({ PUFFERPANEL_URL: 'https://p.test///', PUFFERPANEL_CLIENT_ID: 'a', PUFFERPANEL_CLIENT_SECRET: 'b' });
    assert.equal(cfg.panelUrl, 'https://p.test');
    assert.equal(cfg.timeoutMs, 30000);
    assert.equal(cfg.curseforgeApiKey, undefined);
  });

  test('reads optional CurseForge key and timeout', () => {
    const cfg = loadConfig({
      PUFFERPANEL_URL: 'http://127.0.0.1:8080', PUFFERPANEL_CLIENT_ID: 'a', PUFFERPANEL_CLIENT_SECRET: 'b',
      CURSEFORGE_API_KEY: ' key ', PUFFERPANEL_TIMEOUT_MS: '5000',
    });
    assert.equal(cfg.curseforgeApiKey, 'key');
    assert.equal(cfg.timeoutMs, 5000);
  });
});

describe('utilities', () => {
  test('deepMerge merges objects and replaces arrays', () => {
    const out = deepMerge({ run: { command: 'a', autostart: false }, install: [1, 2] }, { run: { autostart: true }, install: [3] });
    assert.deepEqual(out, { run: { command: 'a', autostart: true }, install: [3] });
  });

  test('deepMerge refuses prototype pollution keys', () => {
    assert.throws(() => deepMerge({}, JSON.parse('{"__proto__": {"polluted": true}}')), /unsafe key/);
  });

  test('encodeFilePath keeps slashes, encodes segments, and rejects traversal', () => {
    assert.equal(encodeFilePath('/world/my file.dat'), 'world/my%20file.dat');
    assert.throws(() => encodeFilePath('../etc/passwd'), /\.\./);
  });

  test('tailLines returns the last N lines', () => {
    const r = tailLines('a\nb\nc\nd\n', 2);
    assert.deepEqual(r.lines, ['c', 'd']);
    assert.equal(r.dropped, 2);
  });
});

describe('authentication', () => {
  test('caches the bearer token across calls', async () => {
    const fake = createFakePanel();
    fake.makeServer('s1');
    const mcp = await connect(testConfig, fake.fetch);
    try {
      await mcp.call('pp_get_server', { serverId: 's1' });
      await mcp.call('pp_get_server', { serverId: 's1' });
      const tokenCalls = fake.state.calls.filter((c) => c.path === '/oauth2/token');
      assert.equal(tokenCalls.length, 1);
    } finally {
      await mcp.close();
    }
  });

  test('re-authenticates once when the token is rejected', async () => {
    const fake = createFakePanel();
    fake.makeServer('s1');
    const mcp = await connect(testConfig, fake.fetch);
    try {
      await mcp.call('pp_get_server', { serverId: 's1' });
      fake.state.rejectNextToken = true;
      const res = await mcp.call('pp_get_server', { serverId: 's1' });
      assert.equal(res.server.id, 's1');
      assert.equal(fake.state.calls.filter((c) => c.path === '/oauth2/token').length, 2);
    } finally {
      await mcp.close();
    }
  });

  test('bad credentials give an actionable error without leaking the secret', async () => {
    const fake = createFakePanel();
    fake.makeServer('s1');
    const mcp = await connect({ ...testConfig, clientSecret: 'wrong-secret' }, fake.fetch);
    try {
      const res = await mcp.call('pp_get_server', { serverId: 's1' });
      assert.equal(res.isError, true);
      assert.match(res.text, /PUFFERPANEL_CLIENT_SECRET/);
      assert.doesNotMatch(res.text, /wrong-secret/);
    } finally {
      await mcp.close();
    }
  });
});

describe('server tools', () => {
  let fake;
  let mcp;
  before(async () => {
    fake = createFakePanel();
    mcp = await connect(testConfig, fake.fetch);
  });
  after(async () => mcp.close());

  test('registers the expected tool set with descriptions and schemas', async () => {
    const { tools } = await mcp.client.listTools();
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, 'tool names must be unique');
    for (const expected of ['pp_list_servers', 'pp_power', 'pp_set_modpack', 'pp_update_definition', 'pp_delete_server', 'pp_read_console']) {
      assert.ok(names.includes(expected), `missing ${expected}`);
    }
    for (const t of tools) {
      assert.ok(t.description && t.description.length > 30, `${t.name} needs a description`);
      assert.equal(t.inputSchema.type, 'object');
    }
    assert.ok(tools.length >= 25);
  });

  test('pp_list_servers passes filters as query parameters', async () => {
    fake.state.calls.length = 0;
    await mcp.call('pp_list_servers', { name: 'mc*', nodeId: 2, limit: 5 });
    const call = fake.state.calls.find((c) => c.path === '/api/servers');
    assert.equal(call.query.name, 'mc*');
    assert.equal(call.query.node, '2');
    assert.equal(call.query.limit, '5');
    assert.equal(call.query.page, '1');
    assert.ok(!('username' in call.query));
  });

  test('pp_get_server asks for permissions with the bare perms flag', async () => {
    fake.makeServer('perm1');
    fake.state.calls.length = 0;
    await mcp.call('pp_get_server', { serverId: 'perm1', includePermissions: true });
    const call = fake.state.calls.find((c) => c.path === '/api/servers/perm1');
    assert.ok('perms' in call.query);
  });

  test('pp_power posts to the correct action endpoint', async () => {
    fake.makeServer('pw1');
    fake.state.calls.length = 0;
    const res = await mcp.call('pp_power', { serverId: 'pw1', action: 'start' });
    assert.equal(res.accepted, true);
    assert.ok(fake.state.calls.some((c) => c.method === 'POST' && c.path === '/api/servers/pw1/start'));
  });

  test('pp_read_console decodes base64 logs and honours the tail', async () => {
    const s = fake.makeServer('con1');
    s.console.push('line one\n', 'line two\n', 'line three\n');
    const res = await mcp.call('pp_read_console', { serverId: 'con1', tail: 2 });
    assert.deepEqual(res.lines, ['line two', 'line three']);
    assert.equal(res.epoch, 3);
    assert.equal(res.droppedLines, 1);
  });

  test('pp_power stop warns when the definition has no stop command', async () => {
    const s = fake.makeServer('stopw1', { status: { running: true, installing: false } });
    s.definition.run = { command: 'cat' };
    const res = await mcp.call('pp_power', { serverId: 'stopw1', action: 'stop' });
    assert.equal(res.accepted, true);
    assert.match(res.warnings[0], /no stop command/);
  });

  test('pp_power stop does not warn when a stop command exists', async () => {
    const s = fake.makeServer('stopw2', { status: { running: true, installing: false } });
    s.definition.run = { command: 'cat', stop: 'stop' };
    const res = await mcp.call('pp_power', { serverId: 'stopw2', action: 'stop' });
    assert.equal(res.warnings, undefined);
  });

  test('pp_send_command sends raw text', async () => {
    const s = fake.makeServer('cmd1', { status: { running: true, installing: false } });
    fake.state.calls.length = 0;
    const res = await mcp.call('pp_send_command', { serverId: 'cmd1', command: 'say hi' });
    assert.equal(res.sent, 'say hi');
    const call = fake.state.calls.find((c) => c.path === '/api/servers/cmd1/console' && c.method === 'POST');
    assert.equal(call.body, 'say hi');
    assert.equal(call.headers['Content-Type'], 'text/plain; charset=utf-8');
    assert.equal(s.console.length, 1);
  });

  test('pp_update_definition refuses while the server is running', async () => {
    fake.makeServer('ud1', { status: { running: true, installing: false } });
    fake.state.calls.length = 0;
    const res = await mcp.call('pp_update_definition', { serverId: 'ud1', changes: { run: { autostart: true } } });
    assert.equal(res.isError, true);
    assert.match(res.text, /Stop it first/);
    assert.ok(!fake.state.calls.some((c) => c.method === 'PUT'));
  });

  test('pp_get_variables returns admin-only variables that GET /data hides', async () => {
    const s = fake.makeServer('var1');
    const res = await mcp.call('pp_get_variables', { serverId: 'var1' });
    assert.equal(res.projectId.value, 0);
    assert.ok(res.projectId, 'admin-only projectId must be included');
    assert.ok(s);
  });

  test('pp_update_definition deep-merges into the current definition when stopped', async () => {
    const s = fake.makeServer('ud2');
    const before = structuredClone(s.definition);
    const res = await mcp.call('pp_update_definition', { serverId: 'ud2', changes: { run: { autostart: true } } });
    assert.deepEqual(res.updated, ['run']);
    assert.equal(s.definition.run.autostart, true);
    assert.equal(s.definition.run.command, before.run.command);
    assert.deepEqual(s.definition.install, before.install);
  });

  test('pp_update_definition refuses panel-only keys', async () => {
    fake.makeServer('ud3');
    const res = await mcp.call('pp_update_definition', { serverId: 'ud3', changes: { name: 'nope' } });
    assert.equal(res.isError, true);
    assert.match(res.text, /pp_rename_server/);
  });

  test('pp_delete_server needs confirm: true', async () => {
    fake.makeServer('del1');
    fake.state.calls.length = 0;
    const refused = await mcp.call('pp_delete_server', { serverId: 'del1', confirm: false });
    assert.equal(refused.isError, true);
    assert.ok(!fake.state.calls.some((c) => c.method === 'DELETE'));
    const done = await mcp.call('pp_delete_server', { serverId: 'del1', confirm: true });
    assert.equal(done.deleted, true);
    assert.ok(fake.state.calls.some((c) => c.method === 'DELETE' && c.path === '/api/servers/del1'));
  });

  test('pp_create_server rejects unknown variables', async () => {
    const templates = { 'mini': { type: 'generic', data: { memory: { type: 'integer', value: 512 } }, install: [], run: {} } };
    const f = createFakePanel({ templates });
    const m = await connect(testConfig, f.fetch);
    try {
      const res = await m.call('pp_create_server', { name: 'x', nodeId: 0, templateName: 'mini', variables: { nope: 1 } });
      assert.equal(res.isError, true);
      assert.match(res.text, /Unknown variables.*nope/);
    } finally {
      await m.close();
    }
  });

  test('pp_create_server applies overrides and runs install when asked', async () => {
    const templates = {
      mini: {
        name: 'mini', readme: 'hi', type: 'generic',
        data: { memory: { type: 'integer', value: 512, userEdit: true }, port: { type: 'integer', value: 25565 } },
        install: [{ type: 'writefile', text: 'x', target: 'x.txt' }], run: { command: 'cat' }, environment: { type: 'host' },
      },
    };
    const f = createFakePanel({ templates });
    f.state.installBehaviour = 'success';
    const m = await connect(testConfig, f.fetch);
    try {
      const res = await m.call('pp_create_server', {
        name: 'My Server', nodeId: 0, templateName: 'mini', variables: { memory: 2048 }, users: ['a@b.test'], install: true, waitSeconds: 0,
      });
      assert.match(res.id, /^[0-9a-f]{8}$/);
      assert.equal(res.install.state, 'started');
      const put = f.state.calls.find((c) => c.method === 'PUT' && c.path === `/api/servers/${res.id}`);
      const body = JSON.parse(put.body);
      assert.equal(body.name, 'My Server');
      assert.equal(body.node, 0);
      assert.deepEqual(body.users, ['a@b.test']);
      assert.equal(body.data.memory.value, 2048);
      assert.equal(body.data.port.value, 25565);
      assert.ok(!('readme' in body));
      assert.ok(f.state.calls.some((c) => c.method === 'POST' && c.path === `/api/servers/${res.id}/install`));
    } finally {
      await m.close();
    }
  });

  test('pp_create_backup rejects names with unsafe characters', async () => {
    fake.makeServer('bk1');
    const res = await mcp.call('pp_create_backup', { serverId: 'bk1', name: 'bad name/../x' });
    assert.equal(res.isError, true);
  });

  test('pp_write_file with createDirs makes the parent folder first', async () => {
    fake.makeServer('wf1');
    fake.state.calls.length = 0;
    await mcp.call('pp_write_file', { serverId: 'wf1', path: 'config/app.toml', content: 'a = 1\n', createDirs: true });
    const folderIdx = fake.state.calls.findIndex((c) => c.path === '/api/servers/wf1/file/config' && 'folder' in c.query);
    const fileIdx = fake.state.calls.findIndex((c) => c.path === '/api/servers/wf1/file/config/app.toml' && c.method === 'PUT');
    assert.ok(folderIdx >= 0 && fileIdx > folderIdx);
    const read = await mcp.call('pp_read_file', { serverId: 'wf1', path: 'config/app.toml' });
    assert.equal(read.content, 'a = 1\n');
    assert.equal(read.truncated, false);
  });

  test('pp_read_file refuses binary content', async () => {
    const s = fake.makeServer('bin1');
    s.files = { 'world.dat': 'abc\u0000def' };
    const res = await mcp.call('pp_read_file', { serverId: 'bin1', path: 'world.dat' });
    assert.equal(res.isError, true);
    assert.match(res.text, /binary/);
  });

  test('pp_install_server reports a successful install from the console', async () => {
    fake.makeServer('in1');
    fake.state.installBehaviour = 'success';
    const res = await mcp.call('pp_install_server', { serverId: 'in1', backup: true, waitSeconds: 30 });
    assert.equal(res.install.state, 'installed');
    assert.ok(res.backup.startsWith('pre-install-'));
  });

  test('pp_install_server reports a failed install from the console', async () => {
    fake.makeServer('in2');
    fake.state.installBehaviour = 'fail';
    const res = await mcp.call('pp_install_server', { serverId: 'in2', backup: false, waitSeconds: 30 });
    fake.state.installBehaviour = 'success';
    assert.equal(res.install.state, 'failed');
    assert.ok(res.install.logTail.some((l) => /Failed to install/.test(l)));
  });

  test('pp_install_server refuses while the server is running', async () => {
    fake.makeServer('in3', { status: { running: true, installing: false } });
    const res = await mcp.call('pp_install_server', { serverId: 'in3' });
    assert.equal(res.isError, true);
    assert.match(res.text, /stopped|Stop it first/);
  });
});

describe('modpacks', () => {
  test('pp_set_modpack refuses servers without a curseforge install step', async () => {
    const fake = createFakePanel();
    const s = fake.makeServer('plain1');
    s.definition.install = [{ type: 'writefile', text: 'x', target: 'x' }];
    const mcp = await connect(testConfig, fake.fetch);
    try {
      const res = await mcp.call('pp_set_modpack', { serverId: 'plain1', projectId: 100, fileId: 2001 });
      assert.equal(res.isError, true);
      assert.match(res.text, /not a modpack server/);
      assert.ok(!fake.state.calls.some((c) => c.method === 'PUT'));
    } finally {
      await mcp.close();
    }
  });

  test('pp_set_modpack refuses while running', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    setupModpackServer(fake, 'mp-run', { running: true });
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      const res = await mcp.call('pp_set_modpack', { serverId: 'mp-run', projectId: 100, fileId: 2001 });
      assert.equal(res.isError, true);
      assert.match(res.text, /running/);
      assert.ok(!fake.state.calls.some((c) => c.method === 'PUT' && c.path.endsWith('/data')));
    } finally {
      await mcp.close();
    }
  });

  test('pp_set_modpack with a CurseForge key resolves latest release, backs up, saves, installs', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    setupModpackServer(fake, 'mp-ok');
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      fake.state.calls.length = 0;
      const res = await mcp.call('pp_set_modpack', { serverId: 'mp-ok', projectId: 100, fileId: 0, waitSeconds: 30 });
      assert.equal(res.modpack.fileId, 2001, 'should resolve to the newest approved release, skipping beta and blocked files');
      assert.equal(res.modpack.fileName, 'v2');
      assert.equal(res.previous.fileId, 2000);
      assert.equal(res.install.state, 'installed');

      const paths = fake.state.calls.map((c) => `${c.method} ${c.path}`);
      const backupIdx = paths.indexOf('POST /api/servers/mp-ok/backup/create');
      const dataIdx = paths.indexOf('PUT /api/servers/mp-ok/data');
      const installIdx = paths.indexOf('POST /api/servers/mp-ok/install');
      assert.ok(backupIdx >= 0 && dataIdx > backupIdx, 'backup must come before the variable write');
      assert.ok(installIdx > dataIdx, 'install must come after the variable write');

      const data = fake.state.servers.get('mp-ok').data;
      assert.equal(data.projectId.value, 100);
      assert.equal(data.fileId.value, 2001);
    } finally {
      await mcp.close();
    }
  });

  test('pp_set_modpack skips the backup when backup=false', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    setupModpackServer(fake, 'mp-nobk');
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      const res = await mcp.call('pp_set_modpack', { serverId: 'mp-nobk', projectId: 100, fileId: 2001, backup: false, install: false });
      assert.equal(res.backup, undefined);
      assert.equal(res.install.state, 'not_run');
      assert.ok(!fake.state.calls.some((c) => c.path.includes('/backup/create')));
    } finally {
      await mcp.close();
    }
  });

  test('pp_set_modpack refuses a file whose author blocks third-party download', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    setupModpackServer(fake, 'mp-blocked');
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      const res = await mcp.call('pp_set_modpack', { serverId: 'mp-blocked', projectId: 100, fileId: 2003, install: false, backup: false });
      assert.equal(res.isError, true);
      assert.match(res.text, /distribution disabled/);
    } finally {
      await mcp.close();
    }
  });

  test('pp_set_modpack without a key warns and stores fileId 0 as latest', async () => {
    const fake = createFakePanel();
    setupModpackServer(fake, 'mp-nokey');
    const mcp = await connect(testConfig, fake.fetch);
    try {
      const res = await mcp.call('pp_set_modpack', { serverId: 'mp-nokey', projectId: 100, fileId: 0, install: false, backup: false });
      assert.equal(res.modpack.fileId, 0);
      assert.ok(res.warnings.some((w) => /CURSEFORGE_API_KEY/.test(w)));
    } finally {
      await mcp.close();
    }
  });

  test('pp_set_modpack reports a failed install', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    fake.state.installBehaviour = 'fail';
    setupModpackServer(fake, 'mp-fail');
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      const res = await mcp.call('pp_set_modpack', { serverId: 'mp-fail', projectId: 100, fileId: 2001, backup: false, waitSeconds: 30 });
      assert.equal(res.install.state, 'failed');
    } finally {
      fake.state.installBehaviour = 'success';
      await mcp.close();
    }
  });

  test('pp_get_modpack reports an available update', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    setupModpackServer(fake, 'mp-info');
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      const res = await mcp.call('pp_get_modpack', { serverId: 'mp-info' });
      assert.equal(res.isModpackServer, true);
      assert.equal(res.modpackName, 'Test Pack');
      assert.equal(res.installedFile, 'v1');
      assert.equal(res.latestRelease.fileId, 2001);
      assert.equal(res.updateAvailable, true);
    } finally {
      await mcp.close();
    }
  });

  test('CurseForge tools explain the missing key', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    const mcp = await connect(testConfig, fake.fetch);
    try {
      const res = await mcp.call('pp_search_modpacks', { query: 'pack' });
      assert.equal(res.isError, true);
      assert.match(res.text, /CURSEFORGE_API_KEY/);
    } finally {
      await mcp.close();
    }
  });

  test('pp_search_modpacks returns matches with the key set', async () => {
    const fake = createFakePanel({ cf: CF_FIXTURE });
    const mcp = await connect({ ...testConfig, curseforgeApiKey: 'cf-key' }, fake.fetch);
    try {
      const res = await mcp.call('pp_search_modpacks', { query: 'test' });
      assert.equal(res[0].projectId, 100);
      assert.equal(res[0].name, 'Test Pack');
    } finally {
      await mcp.close();
    }
  });
});
