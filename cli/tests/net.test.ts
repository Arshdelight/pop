import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectTunnel, fetchUrl, isBypassed, pickProxyServer, resolveProxyFor } from '../src/net.js';

/**
 * 代理取件。这组用例存在的理由是一个**实测过的真实故障**：
 * Node 的 fetch 不读 Windows 注册表里的系统代理，于是开着 Clash 的机器上
 * `practi blob add <https url>` 直接 "fetch failed"。所以这里既测纯解析逻辑，
 * 也用真 socket 起一个本地代理端到端跑一遍。
 */

const servers: (http.Server | net.Server)[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function listen(server: http.Server | net.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr !== null ? addr.port : 0);
    });
  });
}

/* ── 纯解析 ── */

describe('resolveProxyFor', () => {
  const sys = { server: '127.0.0.1:7897' };

  it('uses HTTPS_PROXY for https and HTTP_PROXY for http', () => {
    const env = { HTTPS_PROXY: 'http://p-https:1', HTTP_PROXY: 'http://p-http:2' };
    expect(resolveProxyFor(new URL('https://x.test/a'), { env, systemProxy: null })?.port).toBe('1');
    expect(resolveProxyFor(new URL('http://x.test/a'), { env, systemProxy: null })?.port).toBe('2');
  });

  it('accepts lower-case env names and ALL_PROXY as a fallback', () => {
    expect(resolveProxyFor(new URL('https://x.test/'), { env: { https_proxy: 'http://low:3' }, systemProxy: null })?.port).toBe('3');
    expect(resolveProxyFor(new URL('https://x.test/'), { env: { ALL_PROXY: 'http://all:4' }, systemProxy: null })?.port).toBe('4');
  });

  it('honours NO_PROXY suffixes, wildcard and <local>', () => {
    const env = { HTTPS_PROXY: 'http://p:1' };
    expect(resolveProxyFor(new URL('https://api.internal/'), { env: { ...env, NO_PROXY: 'internal' }, systemProxy: null })).toBeNull();
    expect(resolveProxyFor(new URL('https://a.b.internal/'), { env: { ...env, NO_PROXY: '.b.internal' }, systemProxy: null })).toBeNull();
    expect(resolveProxyFor(new URL('https://any.test/'), { env: { ...env, NO_PROXY: '*' }, systemProxy: null })).toBeNull();
    // <local> 只放行无点主机名
    expect(resolveProxyFor(new URL('https://localhost/'), { env: { ...env, NO_PROXY: '<local>' }, systemProxy: null })).toBeNull();
    expect(resolveProxyFor(new URL('https://example.com/'), { env: { ...env, NO_PROXY: '<local>' }, systemProxy: null })?.hostname).toBe('p');
    // 不在列表里 → 照常走代理
    expect(resolveProxyFor(new URL('https://other.test/'), { env: { ...env, NO_PROXY: 'internal' }, systemProxy: null })?.hostname).toBe('p');
  });

  it('falls back to the system proxy when no env var is set (the Windows case)', () => {
    const p = resolveProxyFor(new URL('https://huggingface.co/x'), { env: {}, systemProxy: sys });
    expect(p?.hostname).toBe('127.0.0.1');
    expect(p?.port).toBe('7897');
  });

  it('never proxies loopback targets, whatever the env or the system proxy says', () => {
    const env = { HTTP_PROXY: 'http://p:1', HTTPS_PROXY: 'http://p:1', ALL_PROXY: 'http://p:1' };
    for (const u of ['http://127.0.0.1:3001/api', 'http://localhost:3001/', 'http://[::1]:3001/', 'http://127.5.4.3/', 'http://api.localhost/']) {
      expect(resolveProxyFor(new URL(u), { env, systemProxy: sys }), u).toBeNull();
    }
    // 非回环照常走代理
    expect(resolveProxyFor(new URL('http://x.test/'), { env, systemProxy: sys })?.port).toBe('1');
  });

  it('returns null when the system proxy is disabled or absent', () => {
    expect(resolveProxyFor(new URL('https://x.test/'), { env: {}, systemProxy: null })).toBeNull();
  });

  it('reads a per-scheme WinINET list and its ProxyOverride bypass', () => {
    const list = { server: 'http=h1:1;https=h2:2', override: 'skipme' };
    expect(resolveProxyFor(new URL('https://x.test/'), { env: {}, systemProxy: list })?.port).toBe('2');
    expect(resolveProxyFor(new URL('http://x.test/'), { env: {}, systemProxy: list })?.port).toBe('1');
    expect(resolveProxyFor(new URL('https://skipme/'), { env: {}, systemProxy: list })).toBeNull();
  });

  it('exposes the small parsers directly', () => {
    expect(pickProxyServer('h:1', 'https')).toBe('h:1');
    expect(pickProxyServer('http=h1:1;https=h2:2', 'https')).toBe('h2:2');
    expect(pickProxyServer('http=h1:1;https=h2:2', 'http')).toBe('h1:1');
    expect(pickProxyServer('   ', 'http')).toBeNull();
    expect(isBypassed('a.example.com', 'example.com')).toBe(true);
    expect(isBypassed('a.example.com', '.example.com')).toBe(true);
    expect(isBypassed('notexample.com', 'example.com')).toBe(false);
  });
});

/* ── 端到端（真 socket）── */

describe('fetchUrl', () => {
  /** 一个只会说「代理语」的极简 HTTP 代理：收绝对 URI 请求，一律转给本机的源站（主机名随意，
   *  这样用例可以拿非回环的主机名当目标——回环地址 practi 从不走代理） */
  async function startProxy(): Promise<{ port: number; seen: string[] }> {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url ?? '');
      const target = new URL(req.url ?? '');
      const up = http.request(
        { host: '127.0.0.1', port: target.port, path: `${target.pathname}${target.search}`, method: 'GET' },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      up.on('error', () => { res.writeHead(502); res.end('bad gateway'); });
      up.end();
    });
    const port = await listen(server);
    return { port, seen };
  }

  async function startOrigin(): Promise<number> {
    const server = http.createServer((req, res) => {
      if (req.url === '/big') {
        res.writeHead(200, { 'content-length': String(10 * 1024 * 1024) });
        res.end(Buffer.alloc(10 * 1024 * 1024));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('hello through the proxy');
    });
    return listen(server);
  }

  it('fetches directly when no proxy is configured', async () => {
    const origin = await startOrigin();
    const r = await fetchUrl(`http://127.0.0.1:${origin}/ok`, { proxy: { env: {}, systemProxy: null } });
    expect(r.ok).toBe(true);
    expect(r.bytes.toString()).toBe('hello through the proxy');
    expect(r.contentType).toBe('text/plain');
  });

  it('routes the request through the proxy when one is configured', async () => {
    const origin = await startOrigin();
    const proxy = await startProxy();
    const r = await fetchUrl(`http://hub.test:${origin}/via-proxy`, {
      proxy: { env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` }, systemProxy: null },
    });
    expect(r.ok).toBe(true);
    expect(r.bytes.toString()).toBe('hello through the proxy');
    // 关键断言：请求确实是被**代理**转发的（绝对 URI 形态）
    expect(proxy.seen).toHaveLength(1);
    expect(proxy.seen[0]).toContain('/via-proxy');
    expect(proxy.seen[0].startsWith('http://')).toBe(true);
  });

  it('declares content-length for a request body so it is not sent chunked (issue #5)', async () => {
    // 只记录不转发的代理：hub 前面那一层读不到 DELETE 的 chunked 请求体，所以代理路径的
    // 带体请求必须与直连 fetch 一样自带 content-length
    const seen: Array<{ method?: string; length?: string; chunked?: string }> = [];
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method, length: req.headers['content-length'], chunked: req.headers['transfer-encoding'] });
      req.resume();
      req.on('end', () => { res.writeHead(200); res.end('ok'); });
    });
    const proxy = await listen(server);
    const viaProxy = { proxy: { env: { HTTP_PROXY: `http://127.0.0.1:${proxy}` }, systemProxy: null } };

    const body = '{"code":"000000"}';
    await fetchUrl(`http://hub.test:${proxy}/sub`, { ...viaProxy, method: 'DELETE', body });
    await fetchUrl(`http://hub.test:${proxy}/sub`, { ...viaProxy, method: 'PATCH', body });
    await fetchUrl(`http://hub.test:${proxy}/sub`, viaProxy);

    expect(seen[0]).toEqual({ method: 'DELETE', length: String(Buffer.byteLength(body)) });
    expect(seen[1]).toEqual({ method: 'PATCH', length: String(Buffer.byteLength(body)) });
    expect(seen[2]).toEqual({ method: 'GET' });
  });

  it('never routes a loopback target through the proxy (DELETE bodies get dropped by forwarding proxies)', async () => {
    const origin = await startOrigin();
    const proxy = await startProxy();
    const r = await fetchUrl(`http://127.0.0.1:${origin}/direct`, {
      proxy: { env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: '' }, systemProxy: { server: `127.0.0.1:${proxy.port}` } },
    });
    expect(r.ok).toBe(true);
    expect(r.bytes.toString()).toBe('hello through the proxy');
    expect(proxy.seen).toEqual([]);
  });

  it('follows redirects itself when going through a proxy', async () => {
    const origin = await new Promise<number>((resolve) => {
      const server = http.createServer((req, res) => {
        if (req.url === '/start') {
          res.writeHead(302, { location: '/end' });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end('landed');
      });
      void listen(server).then(resolve);
    });
    const proxy = await startProxy();
    const r = await fetchUrl(`http://hub.test:${origin}/start`, {
      proxy: { env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` }, systemProxy: null },
    });
    expect(r.status).toBe(200);
    expect(r.bytes.toString()).toBe('landed');
    expect(r.finalUrl).toContain('/end');
    expect(proxy.seen.length).toBeGreaterThan(0);
  });

  it('enforces the byte cap', async () => {
    const origin = await startOrigin();
    await expect(
      fetchUrl(`http://127.0.0.1:${origin}/big`, { maxBytes: 1024, proxy: { env: {}, systemProxy: null } }),
    ).rejects.toThrow(/too large/);
  });

  it('reports a non-2xx status as not ok (the caller decides what to say)', async () => {
    const origin = await new Promise<number>((resolve) => {
      const server = http.createServer((_req, res) => { res.writeHead(404); res.end('nope'); });
      void listen(server).then(resolve);
    });
    const r = await fetchUrl(`http://127.0.0.1:${origin}/missing`, { proxy: { env: {}, systemProxy: null } });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
  });
});

describe('connectTunnel', () => {
  it('sends a CONNECT for the target authority and resolves on 200', async () => {
    const seen: string[] = [];
    const server = net.createServer((socket) => {
      socket.once('data', (buf) => {
        seen.push(buf.toString('latin1').split('\r\n')[0]);
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        // 隧道建立后不转发，只为验证握手与解析
      });
    });
    const port = await listen(server);
    const target = new URL('https://example.com/some/path');
    const socket = await connectTunnel(new URL(`http://127.0.0.1:${port}`), target);
    expect(seen[0]).toBe('CONNECT example.com:443 HTTP/1.1');
    socket.destroy();
  });

  it('rejects with the proxy status when the tunnel is refused', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
        socket.end();
      });
    });
    const port = await listen(server);
    await expect(
      connectTunnel(new URL(`http://127.0.0.1:${port}`), new URL('https://blocked.test/')),
    ).rejects.toThrow(/HTTP 403/);
  });

  it('reports an unreachable proxy instead of hanging', async () => {
    // 端口 1 上不会有代理
    await expect(
      connectTunnel(new URL('http://127.0.0.1:1'), new URL('https://x.test/')),
    ).rejects.toThrow(/unreachable/);
  });
});

/* ── UA（2026-12-18）：两条路径统一带 practi/<版本> (+<仓库地址>) —— 直连原来是 Node 缺省
 * UA，hub 的流量统计会把 practi 归成 node。调用方的 headers 可以覆盖。 */

describe('fetchUrl user agent', () => {
  it('direct path sends the practi UA (not the undici default)', async () => {
    let ua: string | undefined;
    const server = http.createServer((req, res) => {
      ua = req.headers['user-agent'];
      res.writeHead(200);
      res.end('ok');
    });
    const port = await listen(server);
    const r = await fetchUrl(`http://127.0.0.1:${port}/ua`, { proxy: { env: {}, systemProxy: null } });
    expect(r.ok).toBe(true);
    expect(ua).toMatch(/^practi\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/Arshdelight\/pop\)$/);
  });

  it('proxied path sends the same UA on the request to the proxy', async () => {
    let ua: string | undefined;
    const proxy = http.createServer((req, res) => {
      ua = req.headers['user-agent'];
      // 只记录不转发：断言点是请求头，不是链路
      res.writeHead(200);
      res.end('ok');
    });
    const port = await listen(proxy);
    await fetchUrl(`http://hub.test:${port}/via`, {
      proxy: { env: { HTTP_PROXY: `http://127.0.0.1:${port}` }, systemProxy: null },
    });
    expect(ua).toMatch(/^practi\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/Arshdelight\/pop\)$/);
  });

  it('caller headers can override the UA', async () => {
    let ua: string | undefined;
    const server = http.createServer((req, res) => {
      ua = req.headers['user-agent'];
      res.writeHead(200);
      res.end('ok');
    });
    const port = await listen(server);
    await fetchUrl(`http://127.0.0.1:${port}/ua`, {
      proxy: { env: {}, systemProxy: null },
      headers: { 'user-agent': 'custom/1.0' },
    });
    expect(ua).toBe('custom/1.0');
  });
});
