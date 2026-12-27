import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { readFile } from 'node:fs/promises';

import worker, { isAllowed, isTooLarge, parseTarget, allowRateLimit, resetRateLimits, resetSocketFallback } from '../index.js';
import { socketFetch, setSocketConnector } from '../socket-fetch.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function createMockSocket(chunks, onWrite) {
  let closed = false;
  const written = [];
  const queue = chunks.map(chunk => (typeof chunk === 'string' ? encoder.encode(chunk) : chunk));
  const socket = {
    get closedState() { return closed; },
    written,
    readable: new ReadableStream({
      pull(controller) {
        if (queue.length === 0) {
          controller.close();
          return;
        }
        controller.enqueue(queue.shift());
      },
      cancel() {
        closed = true;
      },
    }),
    writable: new WritableStream({
      write(chunk) {
        const copy = new Uint8Array(chunk);
        written.push(copy);
        onWrite?.(copy);
      },
    }),
    close() {
      closed = true;
    },
  };
  return socket;
}

function splitBytes(text, size = 1) {
  const bytes = encoder.encode(text);
  const out = [];
  for (let i = 0; i < bytes.byteLength; i += size) {
    out.push(bytes.slice(i, i + size));
  }
  return out;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const assetEnv = {
  ASSETS: { async fetch(request) {
    const file = new URL(request.url).pathname.slice(1);
    return new Response(request.method === 'HEAD' ? null : await readFile(new URL(`../public/${file}`, import.meta.url)), {
      headers: { 'content-type': file.endsWith('.svg') ? 'image/svg+xml' : 'text/html' },
    });
  } },
};

beforeEach(() => {
  resetRateLimits();
  resetSocketFallback();
  setSocketConnector(null);
});

test('serves the shared homepage and assets without using proxy quota', async () => {
  for (let i = 0; i < 12; i++) {
    const response = await worker.fetch(new Request('https://proxy.test/'), assetEnv);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /GitHub Accelerator/);
  }
  const homepage = await worker.fetch(new Request('https://proxy.test/', { method: 'HEAD' }), assetEnv);
  assert.equal(homepage.status, 200);
  assert.equal(homepage.headers.get('content-type'), 'text/html');
  const links = homepage.headers.get('link');
  for (const link of [
    '</.well-known/api-catalog>; rel="api-catalog"',
    '</openapi.json>; rel="service-desc"',
    '</api-docs.md>; rel="service-doc"',
    '</auth.md>; rel="describedby"',
  ]) {
    assert.ok(links.includes(link), link);
  }
  assert.equal(await homepage.text(), '');
  assert.match(await (await worker.fetch(new Request('https://proxy.test/github.svg'), assetEnv)).text(), /<svg/);
  assert.equal(allowRateLimit('unknown'), true);
});

test('returns a separate health status', async () => {
  const response = await worker.fetch(new Request('https://proxy.test/healthz'));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'GitHub Proxy is running.');
  assert.equal(await (await worker.fetch(new Request('https://proxy.test/healthz', { method: 'HEAD' }))).text(), '');
});

test('serves the sitemap and robots.txt with the production canonical URL', async () => {
  const sitemap = await worker.fetch(new Request('https://proxy.test/sitemap.xml'));
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /^application\/xml\b/);
  const xml = await sitemap.text();
  assert.match(xml, /xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"/);
  assert.ok(xml.includes('<url><loc>https://github.sukii.net/</loc></url>'));
  assert.doesNotMatch(xml, /index\.html|healthz|proxy\.test/);

  const robots = await worker.fetch(new Request('https://proxy.test/robots.txt'));
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /^Sitemap: https:\/\/github\.sukii\.net\/sitemap\.xml$/m);
  for (const path of ['/sitemap.xml', '/robots.txt']) {
    const response = await worker.fetch(new Request(`https://proxy.test${path}`, { method: 'HEAD' }));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
  }
});

test('publishes an API linkset and serves each linked resource', async () => {
  const origin = 'https://github.sukii.net';
  const response = await worker.fetch(new Request('https://proxy.test/.well-known/api-catalog'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/linkset+json');
  const { linkset } = await response.json();
  assert.deepEqual(linkset, [{
    anchor: origin + '/',
    'service-desc': [{ href: origin + '/openapi.json', type: 'application/json' }],
    'service-doc': [{ href: origin + '/api-docs.md', type: 'text/markdown' }],
    describedby: [{ href: origin + '/auth.md', type: 'text/markdown' }],
    status: [{ href: origin + '/healthz', type: 'text/plain' }],
  }]);

  const api = linkset[0];
  for (const relation of ['service-desc', 'service-doc', 'describedby', 'status']) {
    const { href, type } = api[relation][0];
    const url = 'https://proxy.test' + new URL(href).pathname;
    const document = await worker.fetch(new Request(url), assetEnv);
    assert.equal(document.status, 200, relation);
    assert.equal(document.headers.get('content-type').split(';')[0], type);
    const content = await document.text();
    if (relation === 'service-desc') {
      const spec = JSON.parse(content);
      assert.match(spec.openapi, /^3\.1\./);
      assert.ok(spec.paths['/api.github.com/repos/{owner}/{repo}'].get);
    } else if (relation === 'describedby') {
      assert.match(content, /Authorization/);
    } else {
      assert.ok(content);
    }
    const head = await worker.fetch(new Request(url, { method: 'HEAD' }), assetEnv);
    assert.equal(head.status, 200, relation);
    assert.equal(await head.text(), '');
  }

  const head = await worker.fetch(new Request('https://proxy.test/.well-known/api-catalog', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'application/linkset+json');
  assert.match(head.headers.get('link'), /<\/\.well-known\/api-catalog>; rel="api-catalog"/);
  assert.equal(await head.text(), '');
});

test('keeps query redirects on the proxy origin', async () => {
  const response = await worker.fetch(new Request('https://proxy.test/?q=//example.com/file'));
  assert.equal(response.headers.get('location'), 'https://proxy.test/example.com/file');
});

test('rejects unsupported targets before fetching', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'));
  for (const path of [
    '/https://example.com/file',
    '/https://github.com:invalid-port/user/repo/archive/main.zip',
    '/perl-pe-para',
    '/https://proxy.test/https://api.github.com/user',
    '/https:/proxy.test/https://api.github.com/user',
  ]) {
    const response = await worker.fetch(new Request('https://proxy.test' + path));
    assert.equal(response.status, 403, path);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('rewrites relative redirects to allowlisted resources without fetching them', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302,
    headers: { location: '../raw/main/file' },
  }));
  const response = await worker.fetch(new Request('https://proxy.test/https://github.com/user/blob/archive/main.zip'));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/https://github.com/user/blob/raw/main/file');
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('upgrades HTTP, rewrites blob paths, and drops forwarding headers', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  const request = new Request('https://proxy.test/http:/github.com/user/blob/blob/main/README.md', {
    headers: {
      authorization: 'Bearer token',
      cookie: 'private=1',
      'proxy-authorization': 'Basic proxy-token',
      'x-forwarded-for': '127.0.0.1',
    },
  });
  assert.equal((await worker.fetch(request)).status, 200);
  const [url, { headers }] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, 'https://github.com/user/blob/raw/main/README.md');
  assert.equal(headers.get('authorization'), 'Bearer token');
  assert.equal(headers.has('cookie'), false);
  assert.equal(headers.has('proxy-authorization'), false);
  assert.equal(headers.has('x-forwarded-for'), false);
});

test('follows a GitHub download redirect without forwarding credentials', async t => {
  const archive = 'https://github.com/openai/openai/archive/main.zip';
  const download = 'https://codeload.github.com/openai/openai/zip/main';
  const fetchMock = t.mock.method(globalThis, 'fetch', async url => url === archive
    ? new Response(null, { status: 302, headers: { location: download } })
    : new Response('archive'));
  const response = await worker.fetch(new Request('https://proxy.test/' + archive, {
    headers: { authorization: 'Bearer token', 'proxy-authorization': 'Basic proxy-token' },
  }));
  assert.equal(await response.text(), 'archive');
  assert.equal(fetchMock.mock.callCount(), 2);
  const [[firstUrl, first], [secondUrl, second]] = fetchMock.mock.calls.map(call => call.arguments);
  assert.equal(firstUrl, archive);
  assert.equal(first.headers.get('authorization'), 'Bearer token');
  assert.equal(first.headers.has('proxy-authorization'), false);
  assert.equal(secondUrl, download);
  assert.equal(second.headers.has('authorization'), false);
  assert.equal(second.headers.has('proxy-authorization'), false);
});

test('proxies GitHub Pages and GitLab Pages subdomains plus gitlab.net', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  const targets = [
    'https://user.github.io/index.html',
    'https://group.gitlab.io/project/index.html',
    'https://gitlab.net/group/project/-/raw/main/README.md',
  ];
  for (const target of targets) {
    const response = await worker.fetch(new Request('https://proxy.test/' + target));
    assert.equal(response.status, 200, target);
  }
  assert.deepEqual(fetchMock.mock.calls.map(call => call.arguments[0]), targets);
});

test('rate limits a single IP to 10 requests per minute', () => {
  const base = 1_000_000;
  for (let i = 0; i < 10; i++) {
    assert.equal(allowRateLimit('1.2.3.4', base + i * 1000), true);
  }
  assert.equal(allowRateLimit('1.2.3.4', base + 10 * 1000), false);
  assert.equal(allowRateLimit('1.2.3.4', base + 61 * 1000), true);
});

test('rate limits all sources to 5 requests per second', () => {
  const now = 5_000_000;
  for (let i = 0; i < 5; i++) {
    assert.equal(allowRateLimit(`10.0.0.${i}`, now), true);
  }
  assert.equal(allowRateLimit('10.0.0.9', now), false);
});

test('rejects requests with content-length over 100MB', async () => {
  const big = String(100 * 1024 * 1024 + 1);
  const response = await worker.fetch(new Request(
    'https://proxy.test/https://github.com/openai/openai/archive/main.zip',
    { method: 'POST', headers: { 'content-length': big } },
  ));
  assert.equal(response.status, 413);
});

test('preserves upstream q parameters and encoded query values', async t => {
  let target;
  t.mock.method(globalThis, 'fetch', async url => { target = url; return new Response('results'); });
  const response = await worker.fetch(new Request('https://proxy.test/https://api.github.com/search/code?q=a%2Bb&per_page=1'));
  assert.equal(await response.text(), 'results');
  assert.equal(target, 'https://api.github.com/search/code?q=a%2Bb&per_page=1');
});

test('allows Git smart HTTP endpoints with or without .git', () => {
  for (const repo of ['repo', 'repo.git']) {
    for (const path of ['info/refs?service=git-upload-pack', 'git-upload-pack', 'git-receive-pack']) {
      assert.equal(isAllowed(parseTarget(`github.com/user/${repo}/${path}`)), true);
    }
  }
  assert.equal(isAllowed(parseTarget('github.com/user/repo/git-arbitrary')), false);
  assert.equal(isAllowed(parseTarget('https://github.com:8443/user/repo/archive/main.zip')), false);
  assert.equal(parseTarget('ftp://github.com/user/repo/archive/main.zip'), null);
});

test('forwards Git POST bodies and Range responses', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(await new Response(init.body).text(), 'git packet');
    assert.equal(init.headers.get('range'), 'bytes=0-3');
    return new Response('pack', { status: 206, headers: { 'content-range': 'bytes 0-3/10', 'set-cookie': 'upstream=1' } });
  });
  const response = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo.git/git-upload-pack', {
    method: 'POST', body: 'git packet', headers: { range: 'bytes=0-3' },
  }));
  assert.equal(response.status, 206);
  assert.equal(await response.text(), 'pack');
  assert.equal(response.headers.get('content-range'), 'bytes 0-3/10');
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.has('set-cookie'), false);
});

test('handles HEAD and CORS preflight', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'HEAD');
    return new Response(null, { headers: { 'content-length': '123' } });
  });
  const head = await worker.fetch(new Request('https://proxy.test/https://raw.githubusercontent.com/user/repo/main/file', { method: 'HEAD' }));
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('content-length'), '123');
  const preflight = await worker.fetch(new Request('https://proxy.test/https://api.github.com/user', {
    method: 'OPTIONS', headers: { 'access-control-request-headers': 'authorization,range' },
  }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization,range');
});

test('bounds download redirects and cancels discarded streams', async t => {
  let calls = 0;
  let cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), {
      status: 302, headers: { location: 'https://codeload.github.com/user/repo/zip/main' },
    });
  });
  const response = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/archive/main.zip'));
  assert.equal(calls, 4);
  assert.equal(cancelled, 3);
  assert.equal(response.status, 302);
  await response.body.cancel();
});

test('does not fetch arbitrary upstream redirect hosts', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302, headers: { location: 'https://example.com/file' },
  }));
  const response = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/archive/main.zip'));
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(response.headers.get('location'), 'https://example.com/file');
});

test('returns 502 on upstream failure', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('timeout'); });
  assert.equal((await worker.fetch(new Request('https://proxy.test/https://api.github.com/user'))).status, 502);
});

test('cancels oversized upstream streams', async t => {
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  t.mock.method(globalThis, 'fetch', async () => new Response(stream, { headers: { 'content-length': '104857601' } }));
  assert.equal((await worker.fetch(new Request('https://proxy.test/https://api.github.com/user'))).status, 413);
  assert.equal(cancelled, true);
});

test('accepts the size boundary and ignores malformed lengths', () => {
  assert.equal(isTooLarge('104857600'), false);
  assert.equal(isTooLarge('104857601'), true);
  for (const length of [null, '', 'invalid', '-1', '1e100', '1.5']) assert.equal(isTooLarge(length), false);
});

test('falls back to cloudflare:sockets on 525 and follows redirect via native fetch', async t => {
  const releaseUrl = 'https://github.com/YaleCheng404/AutoSplatoon/releases/download/v2.0.0/SHA256SUMS.txt';
  const assetUrl = 'https://release-assets.githubusercontent.com/asset/SHA256SUMS.txt';
  let socketRef;
  const sockets = [];
  setSocketConnector((address, options) => {
    assert.deepEqual(address, { hostname: 'github.com', port: 443 });
    assert.deepEqual(options, { secureTransport: 'on', allowHalfOpen: false });
    socketRef = createMockSocket([
      `HTTP/1.1 302 Found\r\nLocation: ${assetUrl}\r\nContent-Length: 0\r\n\r\n`,
    ]);
    sockets.push(socketRef);
    return socketRef;
  });

  const fetchMock = t.mock.method(globalThis, 'fetch', async url => {
    if (url === releaseUrl) return new Response('cf 525', { status: 525 });
    if (url === assetUrl) return new Response('checksum-body', { status: 200 });
    throw new Error(`unexpected fetch: ${url}`);
  });

  const response = await worker.fetch(new Request('https://proxy.test/' + releaseUrl));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'checksum-body');
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(fetchMock.mock.calls.map(call => call.arguments[0]), [releaseUrl, assetUrl]);
  assert.equal(sockets.length, 1);
  assert.equal(socketRef.closedState, true);
  const sent = decoder.decode(concatBytes(socketRef.written));
  assert.match(sent, /^GET \/YaleCheng404\/AutoSplatoon\/releases\/download\/v2\.0\.0\/SHA256SUMS\.txt HTTP\/1\.1\r\n/);
  assert.match(sent, /\r\nHost: github\.com\r\n/);
  assert.match(sent, /\r\nConnection: close\r\n/);
  assert.match(sent, /\r\nAccept-Encoding: identity\r\n/);
});

test('caches 525 hosts so subsequent GET and streaming POST bypass fetch', async t => {
  const getUrl = 'https://github.com/user/repo/archive/main.zip';
  const gitUrl = 'https://github.com/user/repo.git/git-upload-pack';
  const sockets = [];
  setSocketConnector(() => {
    const s = createMockSocket([
      'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
    ]);
    sockets.push(s);
    return s;
  });

  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('cf 525', { status: 525 }));

  const first = await worker.fetch(new Request('https://proxy.test/' + getUrl));
  assert.equal(await first.text(), 'ok');
  assert.equal(fetchMock.mock.callCount(), 1);

  const second = await worker.fetch(new Request('https://proxy.test/' + getUrl));
  assert.equal(await second.text(), 'ok');
  assert.equal(fetchMock.mock.callCount(), 1);

  const streamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('git-pkt'));
      controller.close();
    },
  });
  const third = await worker.fetch(new Request('https://proxy.test/' + gitUrl, {
    method: 'POST',
    body: streamBody,
    duplex: 'half',
  }));
  assert.equal(await third.text(), 'ok');
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(sockets.length, 3);
  assert.ok(sockets.every(s => s.closedState));

  const postRaw = decoder.decode(concatBytes(sockets[2].written));
  assert.match(postRaw, /\r\nTransfer-Encoding: chunked\r\n/);
  assert.ok(postRaw.endsWith('\r\n\r\n7\r\ngit-pkt\r\n0\r\n\r\n'));
});

test('replays small POST bodies with Content-Length on 525', async t => {
  const url = 'https://github.com/user/repo.git/git-upload-pack';
  let socketRef;
  setSocketConnector(() => {
    socketRef = createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\npack']);
    return socketRef;
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('cf 525', { status: 525 }));

  const response = await worker.fetch(new Request('https://proxy.test/' + url, {
    method: 'POST',
    body: 'hello-git',
    headers: { 'content-length': '9' },
  }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'pack');
  const sent = decoder.decode(concatBytes(socketRef.written));
  assert.match(sent, /\r\nContent-Length: 9\r\n/);
  assert.ok(sent.endsWith('\r\n\r\nhello-git'));
  assert.equal(socketRef.closedState, true);
});

test('remembers host and returns 525 for unbuffered streaming POST without Content-Length', async t => {
  const url = 'https://github.com/user/repo.git/git-upload-pack';
  let socketCalls = 0;
  setSocketConnector(() => {
    socketCalls++;
    return createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok']);
  });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('cf 525', { status: 525 }));

  const streamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('part'));
      controller.close();
    },
  });
  const first = await worker.fetch(new Request('https://proxy.test/' + url, {
    method: 'POST',
    body: streamBody,
    duplex: 'half',
  }));
  assert.equal(first.status, 525);
  assert.equal(socketCalls, 0);

  const second = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/file'));
  assert.equal(second.status, 200);
  assert.equal(await second.text(), 'ok');
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(socketCalls, 1);
});

test('socketFetch decodes chunked responses across 1-byte reads with extensions and trailers', async () => {
  const raw = [
    'HTTP/1.1 200 OK',
    'Transfer-Encoding: chunked',
    'Content-Type: text/plain',
    '',
    '5;ext=1',
    'hello',
    '6',
    ' world',
    '0',
    'X-Checksum: abc',
    '',
    '',
  ].join('\r\n');
  const sock = createMockSocket(splitBytes(raw, 1));
  const response = await socketFetch(new URL('https://github.com/test'), {}, () => sock);
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('transfer-encoding'), false);
  assert.equal(response.headers.has('content-length'), false);
  assert.equal(await response.text(), 'hello world');
  assert.equal(sock.closedState, true);
});

test('socketFetch handles Content-Length 0, multi-chunk, and close-delimited bodies', async () => {
  const emptySock = createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n']);
  const emptyRes = await socketFetch(new URL('https://github.com/empty'), {}, () => emptySock);
  assert.equal(await emptyRes.text(), '');
  assert.equal(emptySock.closedState, true);

  const fixedSock = createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\nhel', 'lo ', 'world']);
  const fixedRes = await socketFetch(new URL('https://github.com/fixed'), {}, () => fixedSock);
  assert.equal(await fixedRes.text(), 'hello world');
  assert.equal(fixedSock.closedState, true);

  const closeSock = createMockSocket(['HTTP/1.1 200 OK\r\n\r\nalpha', 'beta']);
  const closeRes = await socketFetch(new URL('https://github.com/close'), {}, () => closeSock);
  assert.equal(await closeRes.text(), 'alphabeta');
  assert.equal(closeSock.closedState, true);
});

test('socketFetch skips 100 Continue and closes immediately for HEAD and 204', async () => {
  const contSock = createMockSocket([
    'HTTP/1.1 100 Continue\r\n\r\n',
    'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
  ]);
  const contRes = await socketFetch(new URL('https://github.com/cont'), {}, () => contSock);
  assert.equal(contRes.status, 200);
  assert.equal(await contRes.text(), 'ok');
  assert.equal(contSock.closedState, true);

  const headSock = createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n']);
  const headRes = await socketFetch(new URL('https://github.com/head'), { method: 'HEAD' }, () => headSock);
  assert.equal(headRes.headers.get('content-length'), '999');
  assert.equal(await headRes.text(), '');
  assert.equal(headSock.closedState, true);

  const noContentSock = createMockSocket(['HTTP/1.1 204 No Content\r\n\r\n']);
  const noContentRes = await socketFetch(new URL('https://github.com/204'), {}, () => noContentSock);
  assert.equal(noContentRes.status, 204);
  assert.equal(await noContentRes.text(), '');
  assert.equal(noContentSock.closedState, true);
});

test('socketFetch preserves multi-value headers, drops CRLF headers, and proxy strips Set-Cookie', async t => {
  const sock = createMockSocket([
    'HTTP/1.1 200 OK\r\nVary: Accept\r\nVary: User-Agent\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Length: 2\r\n\r\nok',
  ]);
  setSocketConnector(() => sock);
  t.mock.method(globalThis, 'fetch', async () => new Response('cf 525', { status: 525 }));

  const response = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/file', {
    headers: { 'x-safe': 'ok' },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('vary'), 'Accept, User-Agent');
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal(await response.text(), 'ok');

  const injectSock = createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n']);
  await socketFetch(new URL('https://github.com/safe'), {
    headers: [['x-bad', 'line1\r\nX-Injected: yes'], ['x-good', 'yes']],
  }, () => injectSock);
  const sent = decoder.decode(concatBytes(injectSock.written));
  assert.equal(sent.includes('X-Injected'), false);
  assert.match(sent, /\r\nx-good: yes\r\n/);
});

test('socket fallback enforces 100MB limit and returns 502 on connect or malformed response errors', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('cf 525', { status: 525 }));

  const bigSock = createMockSocket(['HTTP/1.1 200 OK\r\nContent-Length: 104857601\r\n\r\n']);
  setSocketConnector(() => bigSock);
  assert.equal((await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/big'))).status, 413);
  assert.equal(bigSock.closedState, true);

  resetSocketFallback();
  const badSock = createMockSocket(['NOT-HTTP\r\n\r\n']);
  setSocketConnector(() => badSock);
  assert.equal((await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/bad'))).status, 502);
  assert.equal(badSock.closedState, true);

  resetSocketFallback();
  setSocketConnector(() => { throw new Error('tls failed'); });
  assert.equal((await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/err'))).status, 502);
});

