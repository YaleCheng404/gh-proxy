import site from './site.json' with { type: 'json' };
import { socketFetch } from './socket-fetch.js';

const MAX_REDIRECTS = 3;
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const SOCKET_FALLBACK_TTL_MS = 10 * 60 * 1000;
const MAX_BUFFERED_RETRY_BYTES = 256 * 1024;
const FORBIDDEN_TEXT = 'Forbidden: Invalid resource target.';
const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const SITEMAP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...Object.keys(site.pages).map(path =>
    `  <url><loc>${(site.origin + path).replace(/[&<>"']/g, ch => XML_ENTITIES[ch])}</loc></url>`
  ),
  '</urlset>',
  '',
].join('\n');

const API_CATALOG_PATH = '/.well-known/api-catalog';
const API_CATALOG_TYPE = 'application/linkset+json';
const API_CATALOG_LINK = `<${API_CATALOG_PATH}>; rel="api-catalog"; type="${API_CATALOG_TYPE}"`;
const DISCOVERY_DOCUMENTS = {
  '/openapi.json': { relation: 'service-desc', type: 'application/json' },
  '/api-docs.md': { relation: 'service-doc', type: 'text/markdown' },
  '/auth.md': { relation: 'describedby', type: 'text/markdown' },
};
const HOMEPAGE_LINKS = [
  API_CATALOG_LINK,
  ...Object.entries(DISCOVERY_DOCUMENTS).map(([path, { relation, type }]) =>
    `<${path}>; rel="${relation}"; type="${type}"`
  ),
].join(', ');
const API_CATALOG = JSON.stringify({
  linkset: [{
    anchor: `${site.origin}/`,
    ...Object.fromEntries(Object.entries(DISCOVERY_DOCUMENTS).map(([path, { relation, type }]) =>
      [relation, [{ href: `${site.origin}${path}`, type }]]
    )),
    status: [{ href: `${site.origin}/healthz`, type: 'text/plain' }],
  }],
});
const SITE_RESPONSES = {
  '/healthz': { body: 'GitHub Proxy is running.' },
  '/robots.txt': { body: `User-agent: *\nAllow: /\n\nSitemap: ${site.origin}/sitemap.xml\n` },
  '/sitemap.xml': { body: SITEMAP_XML, headers: { 'content-type': 'application/xml; charset=utf-8' } },
  [API_CATALOG_PATH]: { body: API_CATALOG, headers: { 'content-type': API_CATALOG_TYPE, link: API_CATALOG_LINK } },
};

const OWNER_REPO = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+';
const BLOB_PATH = new RegExp(`^(/${OWNER_REPO}/)blob/`);
const HOST_PATTERNS = [
  [['github.com'], new RegExp(`^/${OWNER_REPO}/(?:releases|archive|blob|raw|info|git-upload-pack|git-receive-pack|tags)(?:/|$)`, 'i')],
  [['raw.githubusercontent.com', 'raw.github.com'], new RegExp(`^/${OWNER_REPO}/.+`, 'i')],
  [['gist.githubusercontent.com', 'gist.github.com'], /^\/[A-Za-z0-9_.-]+\/.+/i],
  [['api.github.com', 'git.io', 'gitlab.com', 'gitlab.net', '*.github.io', '*.gitlab.io'], /^\/.+/],
];
const REDIRECT_HOSTS = new Set([
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const REQUEST_HEADERS_TO_DROP = [
  'cf-connecting-ip', 'cf-ipcountry', 'connection', 'cookie', 'forwarded', 'host',
  'origin', 'proxy-authorization', 'referer', 'transfer-encoding', 'true-client-ip',
  'upgrade', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
];
const RESPONSE_HEADERS_TO_DROP = [
  'clear-site-data', 'content-security-policy-report-only', 'set-cookie', 'transfer-encoding',
];

const perIpRequests = new Map();
const globalRequests = [];
const socketFallbackHosts = new Map();

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error({
        message: 'proxy request failed',
        error: error instanceof Error ? error.message : String(error),
      });
      return text('Proxy Error or Gateway Timeout', 502);
    }
  },
};

async function handle(request, env) {
  const current = new URL(request.url);
  const { origin, pathname } = current;
  if (request.method === 'GET' || request.method === 'HEAD') {
    const queryTarget = pathname === '/' ? current.searchParams.get('q')?.trim() : '';
    if (queryTarget) return Response.redirect(`${origin}/${queryTarget.replace(/^\/+/, '')}`, 301);

    const siteResponse = SITE_RESPONSES[pathname];
    if (siteResponse) {
      return text(request.method === 'HEAD' ? null : siteResponse.body, 200, siteResponse.headers);
    }
    const document = DISCOVERY_DOCUMENTS[pathname];
    if (document) {
      const asset = await env.ASSETS.fetch(request);
      if (!asset.ok) return asset;
      const response = new Response(asset.body, asset);
      response.headers.set('content-type', `${document.type}; charset=utf-8`);
      return response;
    }
    const page = site.pages[pathname];
    if (page) {
      const asset = await env.ASSETS.fetch(new Request(`${origin}/${page}`, request));
      if (pathname !== '/') return asset;
      const response = new Response(asset.body, asset);
      response.headers.append('link', HOMEPAGE_LINKS);
      return response;
    }
    if (pathname === '/index.html' || pathname === '/github.svg') return env.ASSETS.fetch(request);
  }

  const ip = request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown';
  if (!allowRateLimit(ip)) return text('Too Many Requests', 429, { 'retry-after': '1' });
  if (isTooLarge(request.headers.get('content-length'))) return text('Request Entity Too Large', 413);

  if (request.method === 'OPTIONS' && request.headers.has('access-control-request-headers')) {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
        'access-control-allow-headers': request.headers.get('access-control-request-headers') || '*',
        'access-control-max-age': '1728000',
      },
    });
  }

  const target = parseTarget(current.href.slice(origin.length + 1));
  if (!target || !isAllowed(target)) return text(FORBIDDEN_TEXT, 403);
  if (target.hostname === 'github.com') target.pathname = target.pathname.replace(BLOB_PATH, '$1raw/');
  return proxy(request, target);
}

function parseTarget(rawTarget, base) {
  let target = rawTarget.trim();
  if (!target || (/^[a-z][a-z\d+.-]*:/i.test(target) && !/^https?:/i.test(target))) return null;
  if (!base) target = `https://${target.replace(/^https?:\/*/i, '')}`;

  const url = URL.parse(target, base);
  if (url?.protocol === 'http:') url.protocol = 'https:';
  return url?.protocol === 'https:' ? url : null;
}

function isAllowed(url) {
  if (url.protocol !== 'https:' || url.port) return false;
  return HOST_PATTERNS.some(([hosts, path]) =>
    hosts.some(h => (h.startsWith('*.') ? url.hostname.endsWith(h.slice(1)) : url.hostname === h))
    && path.test(url.pathname)
  );
}

async function proxy(request, target, redirects = 0) {
  const { method, body } = request;
  const requestHeaders = new Headers(request.headers);
  for (const header of REQUEST_HEADERS_TO_DROP) requestHeaders.delete(header);
  if (redirects) requestHeaders.delete('authorization');

  const upstream = await fetchUpstream(target, method, requestHeaders, body);
  const headers = new Headers(upstream.headers);
  if (isTooLarge(headers.get('content-length'))) {
    await upstream.body?.cancel();
    return text('Request Entity Too Large', 413);
  }

  const location = headers.get('location');
  const redirect = location ? parseTarget(location, target.href) : null;
  if (redirect) {
    if (isAllowed(redirect)) {
      headers.set('location', `/${redirect.href}`);
    } else if (
      redirects < MAX_REDIRECTS
      && (method === 'GET' || method === 'HEAD')
      && !redirect.port
      && REDIRECT_HOSTS.has(redirect.hostname)
    ) {
      await upstream.body?.cancel();
      return proxy(request, redirect, redirects + 1);
    } else {
      headers.set('location', redirect.href);
    }
  }

  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-expose-headers', '*');
  for (const header of RESPONSE_HEADERS_TO_DROP) headers.delete(header);

  if (method === 'HEAD') await upstream.body?.cancel();
  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

function text(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
  });
}

function prune(timestamps, windowMs, now) {
  while (timestamps.length && timestamps[0] <= now - windowMs) timestamps.shift();
}

function allowRateLimit(ip, now = Date.now()) {
  prune(globalRequests, 1000, now);
  if (globalRequests.length >= 5) return false;

  for (const [key, bucket] of perIpRequests) {
    prune(bucket, 60_000, now);
    if (!bucket.length) perIpRequests.delete(key);
  }
  const bucket = perIpRequests.get(ip) ?? [];
  if (bucket.length >= 10) return false;

  globalRequests.push(now);
  bucket.push(now);
  perIpRequests.set(ip, bucket);
  return true;
}

function resetRateLimits() {
  perIpRequests.clear();
  globalRequests.length = 0;
}

function resetSocketFallback() {
  socketFallbackHosts.clear();
}

async function fetchUpstream(target, method, requestHeaders, body) {
  const now = Date.now();
  const expiresAt = socketFallbackHosts.get(target.hostname);
  if (expiresAt > now) return socketFetch(target, { method, headers: requestHeaders, body });
  if (expiresAt !== undefined) socketFallbackHosts.delete(target.hostname);

  const contentLength = requestHeaders.get('content-length');
  const canBufferBody = body != null
    && method !== 'GET'
    && method !== 'HEAD'
    && /^\d+$/.test(contentLength ?? '')
    && Number(contentLength) <= MAX_BUFFERED_RETRY_BYTES;
  const requestBody = canBufferBody
    ? new Uint8Array(await new Response(body).arrayBuffer())
    : body;

  const upstream = await fetch(target.href, { method, headers: requestHeaders, body: requestBody, redirect: 'manual' });
  if (upstream.status !== 525) return upstream;

  for (const [host, exp] of socketFallbackHosts) {
    if (exp <= now) socketFallbackHosts.delete(host);
  }
  if (body != null && requestBody === body) {
    socketFallbackHosts.set(target.hostname, now + SOCKET_FALLBACK_TTL_MS);
    return upstream;
  }

  await upstream.body?.cancel();
  const fallback = await socketFetch(target, { method, headers: requestHeaders, body: requestBody });
  socketFallbackHosts.set(target.hostname, now + SOCKET_FALLBACK_TTL_MS);
  return fallback;
}

function isTooLarge(contentLength) {
  return /^\d+$/.test(contentLength ?? '') && Number(contentLength) > MAX_FILE_SIZE;
}

export { isAllowed, parseTarget, allowRateLimit, resetRateLimits, resetSocketFallback, isTooLarge };
