// A stateful stand-in for the PufferPanel + CurseForge HTTP APIs, used by unit tests.
// Route shapes follow the Go handlers in pufferpanel v3 (web/api, web/daemon).

export const CLIENT_ID = 'client-id';
export const CLIENT_SECRET = 'client-secret';

export function createFakePanel(options = {}) {
  let tokenCounter = 0;
  const state = {
    calls: [],
    validToken: null,
    servers: new Map(),
    cf: options.cf ?? null, // { mods: {id: mod}, files: {modId: [file]} } or null
    cfCalls: [],
    extracts: [],
    installBehaviour: options.installBehaviour ?? 'success',
    rejectNextToken: false,
    failTokenEndpoint: false,
  };

  function makeServer(id, extra = {}) {
    const server = {
      id,
      status: { running: false, installing: false },
      definition: {
        type: 'minecraft-java',
        display: 'Test',
        install: [{ type: 'writefile', text: 'x', target: 'x.txt' }],
        run: { command: 'cat', autostart: false, autorecover: false, autorestart: false },
        environment: { type: 'host' },
      },
      data: {
        memory: { type: 'integer', value: 1024, userEdit: true },
        projectId: { type: 'integer', value: 0, userEdit: false },
        fileId: { type: 'integer', value: 0, userEdit: false },
      },
      console: [],
      backups: [],
      ...extra,
    };
    state.servers.set(id, server);
    return server;
  }

  function jsonResponse(status, body) {
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  function emptyResponse(status) {
    return new Response(null, { status });
  }

  function consoleSince(server, time) {
    const epoch = server.console.length;
    const start = Number(time) || 0;
    const text = server.console.slice(start).join('');
    return { epoch, logs: Buffer.from(text, 'utf8').toString('base64') };
  }

  async function handleCurseForge(url, init, method) {
    state.cfCalls.push({ method, url: url.toString(), key: init.headers?.['x-api-key'] });
    if (!state.cf) {
      return jsonResponse(500, { error: 'no cf fixture' });
    }
    const key = init.headers?.['x-api-key'];
    if (key !== 'cf-key') {
      return jsonResponse(403, { error: 'forbidden' });
    }
    const path = url.pathname.replace(/^\/v1/, '');
    if (path === '/mods/search') {
      const q = url.searchParams.get('searchFilter') ?? '';
      const data = Object.values(state.cf.mods).filter((m) => m.name.toLowerCase().includes(q.toLowerCase()));
      return jsonResponse(200, { data });
    }
    let m = path.match(/^\/mods\/(\d+)$/);
    if (m) {
      const mod = state.cf.mods[m[1]];
      return mod ? jsonResponse(200, { data: mod }) : jsonResponse(404, { error: 'not found' });
    }
    m = path.match(/^\/mods\/(\d+)\/files$/);
    if (m) {
      return jsonResponse(200, { data: state.cf.files[m[1]] ?? [] });
    }
    m = path.match(/^\/mods\/(\d+)\/files\/(\d+)$/);
    if (m) {
      const file = (state.cf.files[m[1]] ?? []).find((f) => String(f.id) === m[2]);
      return file ? jsonResponse(200, { data: file }) : jsonResponse(404, { error: 'not found' });
    }
    return jsonResponse(404, { error: 'unknown route' });
  }

  async function fetchImpl(input, rawInit = {}) {
    let init = rawInit;
    if (init.body && typeof init.body !== 'string') {
      // Streamed body (file upload): read it fully, as the real server would.
      const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
      init = { ...init, body: bytes };
    }
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = init.headers ?? {};

    if (url.hostname === 'api.curseforge.com') {
      return handleCurseForge(url, { headers }, method);
    }

    state.calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body: init.body });

    if (url.pathname === '/oauth2/token') {
      if (state.failTokenEndpoint) {
        return jsonResponse(400, { error: 'invalid_client' });
      }
      const form = new URLSearchParams(init.body);
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) {
        return jsonResponse(400, { error: 'invalid_client' });
      }
      tokenCounter += 1;
      state.validToken = `token-${tokenCounter}`;
      return jsonResponse(200, { access_token: state.validToken, token_type: 'Bearer', expires_in: 3600 });
    }

    if (state.rejectNextToken) {
      state.rejectNextToken = false;
      state.validToken = null;
    }
    if (headers.Authorization !== `Bearer ${state.validToken}`) {
      return jsonResponse(401, { msg: 'Unauthorized', code: 'ErrUnauthorized' });
    }

    const templateMatch = url.pathname.match(/^\/api\/templates\/(\d+)\/(.+)$/);
    if (templateMatch && method === 'GET') {
      const tpl = (options.templates ?? {})[decodeURIComponent(templateMatch[2])];
      return tpl ? jsonResponse(200, tpl) : jsonResponse(404, { msg: 'Template not found', code: 'ErrTemplateNotFound' });
    }
    if (url.pathname === '/api/nodes') {
      return jsonResponse(200, [{ id: 0, name: 'LocalNode', isLocal: true }]);
    }

    const serverMatch = url.pathname.match(/^\/api\/servers\/([^/]+)(\/.*)?$/);
    if (!serverMatch) {
      return jsonResponse(404, { msg: 'no route', code: 'ErrNotFound' });
    }
    const serverId = decodeURIComponent(serverMatch[1]);
    const sub = serverMatch[2] ?? '';

    if (sub === '' && method === 'PUT') {
      const body = JSON.parse(init.body);
      const server = makeServer(serverId, {
        definition: { ...body, data: undefined, users: undefined, node: undefined, name: undefined },
        data: body.data,
      });
      server.name = body.name;
      return jsonResponse(200, { id: serverId });
    }
    if (sub === '' && method === 'DELETE') {
      state.servers.delete(serverId);
      return emptyResponse(204);
    }

    const server = state.servers.get(serverId);
    if (!server) {
      return jsonResponse(404, { error: { msg: 'Server not found', code: 'ErrServerNotFound' } });
    }

    if (sub === '' && method === 'GET') {
      return jsonResponse(200, { server: { id: server.id, name: server.name ?? server.id, type: server.definition?.type } });
    }
    if (sub === '/status' && method === 'GET') return jsonResponse(200, server.status);
    if (sub === '/stats' && method === 'GET') return jsonResponse(200, { cpu: 1.5, memory: 512 });
    if (sub === '/definition' && method === 'GET') {
      // The real definition carries the full variable map under "data".
      return jsonResponse(200, { ...server.definition, data: server.data });
    }
    if (sub === '/definition' && method === 'PUT') {
      if (server.status.running || server.status.installing) {
        return jsonResponse(500, { error: { msg: 'Server must be idle', code: 'ErrServerNotIdle' } });
      }
      const incoming = JSON.parse(init.body);
      server.data = incoming.data ?? server.data;
      server.definition = { ...incoming, data: undefined };
      return emptyResponse(204);
    }
    if (sub === '/data' && method === 'GET') {
      // Real panel: only user-editable variables are visible here.
      const visible = Object.fromEntries(Object.entries(server.data).filter(([, v]) => v.userEdit));
      return jsonResponse(200, { data: visible });
    }
    if (sub === '/data' && method === 'PUT') {
      const values = JSON.parse(init.body);
      for (const [k, v] of Object.entries(values)) {
        server.data[k] = { ...(server.data[k] ?? {}), value: v };
      }
      return emptyResponse(204);
    }
    if (sub === '/console' && method === 'GET') {
      return jsonResponse(200, consoleSince(server, url.searchParams.get('time')));
    }
    if (sub === '/console' && method === 'POST') {
      if (server.status.running !== true) {
        return jsonResponse(500, { error: { msg: 'Server is not running', code: 'ErrServerNotRunning' } });
      }
      server.console.push(`> ${init.body}\n`);
      return emptyResponse(204);
    }
    if (sub === '/install' && method === 'POST') {
      server.status.installing = true;
      server.console.push('Installing server\n');
      if (state.installBehaviour === 'success') {
        server.console.push('Server installed\n');
      } else {
        server.console.push('Failed to install server\n');
      }
      server.status.installing = false;
      return emptyResponse(202);
    }
    if (sub === '/backup/create' && method === 'POST') {
      const name = url.searchParams.get('name');
      server.backups.push({ id: server.backups.length + 1, name });
      return jsonResponse(200, { backupFileName: `${name}.tar.gz` });
    }
    if (sub === '/backup' && method === 'GET') return jsonResponse(200, server.backups);
    if (sub.startsWith('/start') || sub.startsWith('/stop') || sub.startsWith('/kill') || sub.startsWith('/restart')) {
      if (method === 'POST') {
        server.status.running = !sub.startsWith('/stop') && !sub.startsWith('/kill');
        return emptyResponse(202);
      }
    }
    if (sub.startsWith('/name/') && method === 'PUT') {
      server.name = decodeURIComponent(sub.slice('/name/'.length));
      return emptyResponse(204);
    }
    if (sub.startsWith('/user/')) {
      const email = decodeURIComponent(sub.slice('/user/'.length));
      server.users ??= {};
      if (method === 'PUT') {
        server.users[email] = JSON.parse(init.body).scopes;
        return emptyResponse(204);
      }
      if (method === 'DELETE') {
        delete server.users[email];
        return emptyResponse(204);
      }
    }
    if (sub === '/user' && method === 'GET') {
      return jsonResponse(200, Object.entries(server.users ?? {}).map(([email, scopes]) => ({ email, scopes })));
    }
    if (sub.startsWith('/file/') || sub === '/file') {
      const path = decodeURIComponent(sub.slice('/file/'.length)).replace(/\/+$/, '');
      server.files ??= {};
      server.folders ??= new Set();
      if (method === 'PUT') {
        if (url.searchParams.has('folder')) {
          server.folders.add(path);
          return emptyResponse(204);
        }
        const body = init.body ?? Buffer.alloc(0);
        server.files[path] = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        return emptyResponse(204);
      }
      if (method === 'GET') {
        const prefix = path === '' ? '' : `${path}/`;
        const isFolder = path === '' || server.folders.has(path) || Object.keys(server.files).some((f) => f.startsWith(prefix));
        if (!isFolder && !(path in server.files)) return emptyResponse(404);
        if (path in server.files && !isFolder) {
          return new Response(server.files[path], { status: 200, headers: { 'content-type': 'application/octet-stream' } });
        }
        const names = new Map();
        if (path !== '') names.set('..', { name: '..', isFile: false });
        for (const f of Object.keys(server.files)) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          const name = rest.split('/')[0];
          names.set(name, { name, isFile: !rest.includes('/') });
        }
        for (const d of server.folders) {
          if (!d.startsWith(prefix) || d === path) continue;
          const name = d.slice(prefix.length).split('/')[0];
          if (!names.has(name)) names.set(name, { name, isFile: false });
        }
        // Real panel: a bare array of entries (see web/daemon/server.go getFile).
        return jsonResponse(200, [...names.values()]);
      }
      if (method === 'DELETE') {
        delete server.files[path];
        return emptyResponse(204);
      }
    }
    if (sub.startsWith('/extract/') && method === 'POST') {
      const archive = decodeURIComponent(sub.slice('/extract/'.length));
      const dest = url.searchParams.get('destination') ?? '';
      state.extracts ??= [];
      state.extracts.push({ archive, dest });
      server.files ??= {};
      server.folders ??= new Set();
      if (!(archive in server.files)) return jsonResponse(500, { error: { msg: 'no such file or directory', code: 'ErrGeneric' } });
      // Simulate a pack: a start script and a nested folder, rooted at the destination.
      const root = dest === '/' ? '' : dest.replace(/^\/+|\/+$/g, '');
      const join = (...parts) => parts.filter(Boolean).join('/');
      server.files[join(root, 'run.sh')] = Buffer.from('echo hi\n');
      server.files[join(root, 'mods', 'mod.jar')] = Buffer.from('jar');
      server.folders.add(join(root, 'mods'));
      return emptyResponse(204);
    }
    return jsonResponse(404, { msg: `No fake route for ${method} ${url.pathname}`, code: 'ErrNotFound' });
  }

  return { fetch: fetchImpl, state, makeServer };
}
