import site from './site.json' with { type: 'json' };

const MAX_REDIRECTS = 3;
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const HEALTH_TEXT = 'GitHub Proxy is running.';
const FORBIDDEN_TEXT = 'Forbidden: Invalid resource target.';
const ROBOTS_TEXT = `User-agent: *\nAllow: /\n\nSitemap: ${site.origin}/sitemap.xml\n`;
const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const sitemapEntries = Object.keys(site.pages).map(path => {
  const location = (site.origin + path).replace(/[&<>"']/g, character => XML_ENTITIES[character]);
  return `  <url><loc>${location}</loc></url>`;
});
const SITEMAP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...sitemapEntries,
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
  'cf-connecting-ip',
  'cf-ipcountry',
  'connection',
  'cookie',
  'forwarded',
  'host',
  'origin',
  'proxy-authorization',
  'referer',
  'transfer-encoding',
  'true-client-ip',
  'upgrade',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
];
const RESPONSE_HEADERS_TO_DROP = [
  'clear-site-data',
  'content-security-policy-report-only',
  'set-cookie',
  'transfer-encoding',
];
const RATE_LIMIT = {
  ipWindowMs: 60 * 1000,
  ipMaxRequests: 10,
  globalWindowMs: 1000,
  globalMaxRequests: 5,
};
const perIpRequests = new Map();
const globalRequests = [];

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
  if (['GET', 'HEAD'].includes(request.method)) {
    if (current.pathname === '/') {
      const queryTarget = current.searchParams.get('q')?.trim();
      if (queryTarget) {
        return Response.redirect(`${current.origin}/${queryTarget.replace(/^\/+/, '')}`, 301);
      }
    }
    const head = request.method === 'HEAD';
    if (current.pathname === '/healthz') {
      return text(head ? null : HEALTH_TEXT);
    }
    if (current.pathname === '/sitemap.xml') {
      return text(head ? null : SITEMAP_XML, 200, { 'content-type': 'application/xml; charset=utf-8' });
    }
    if (current.pathname === '/robots.txt') {
      return text(head ? null : ROBOTS_TEXT);
    }
    if (current.pathname === API_CATALOG_PATH) {
      return text(head ? null : API_CATALOG, 200, {
        'content-type': API_CATALOG_TYPE,
        link: API_CATALOG_LINK,
      });
    }
    const document = DISCOVERY_DOCUMENTS[current.pathname];
    if (document) {
      const asset = await env.ASSETS.fetch(request);
      if (!asset.ok) return asset;
      const response = new Response(asset.body, asset);
      response.headers.set('content-type', `${document.type}; charset=utf-8`);
      return response;
    }
    const page = site.pages[current.pathname];
    if (page) {
      const asset = await env.ASSETS.fetch(new Request(`${current.origin}/${page}`, request));
      if (current.pathname !== '/') return asset;
      const response = new Response(asset.body, asset);
      response.headers.append('link', HOMEPAGE_LINKS);
      return response;
    }
    if (['/index.html', '/github.svg'].includes(current.pathname)) {
      return env.ASSETS.fetch(request);
    }
  }

  if (!allowRateLimit(clientIp(request))) {
    return text('Too Many Requests', 429, { 'retry-after': '1' });
  }
  if (isTooLarge(request.headers.get('content-length'))) {
    return text('Request Entity Too Large', 413);
  }

  if (request.method === 'OPTIONS' && request.headers.has('access-control-request-headers')) {
    return preflight(request);
  }

  const target = parseTarget(current.href.slice(current.origin.length + 1));
  if (!target || !isAllowed(target)) return text(FORBIDDEN_TEXT, 403);
  if (target.hostname === 'github.com') {
    target.pathname = target.pathname.replace(BLOB_PATH, '$1raw/');
  }

  return proxy(request, target);
}

function parseTarget(rawTarget, base) {
  let target = rawTarget.trim();
  if (!target) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(target) && !/^https?:/i.test(target)) return null;

  if (!base) {
    target = `https://${target.replace(/^https?:\/*/i, '')}`;
  }

  const url = URL.parse(target, base);
  if (url?.protocol === 'http:') url.protocol = 'https:';
  return url?.protocol === 'https:' ? url : null;
}

function hostMatches(host, pattern) {
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1));
  return host === pattern;
}

function isAllowed(url) {
  if (url.protocol !== 'https:' || url.port) return false;
  return HOST_PATTERNS.some(([hosts, path]) =>
    hosts.some(host => hostMatches(url.hostname, host)) && path.test(url.pathname)
  );
}

async function proxy(request, target, redirects = 0) {
  const { method, body } = request;
  const requestHeaders = new Headers(request.headers);
  for (const header of REQUEST_HEADERS_TO_DROP) requestHeaders.delete(header);
  if (redirects) requestHeaders.delete('authorization');
  const upstream = await fetch(target.href, { method, headers: requestHeaders, body, redirect: 'manual' });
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
      && ['GET', 'HEAD'].includes(method)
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
  RESPONSE_HEADERS_TO_DROP.forEach(header => headers.delete(header));

  if (method === 'HEAD') await upstream.body?.cancel();
  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

function preflight(request) {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': METHODS.join(','),
      'access-control-allow-headers': request.headers.get('access-control-request-headers') || '*',
      'access-control-max-age': '1728000',
    },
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

function clientIp(request) {
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown';
}

function allowRateLimit(ip, now = Date.now()) {
  prune(globalRequests, RATE_LIMIT.globalWindowMs, now);
  if (globalRequests.length >= RATE_LIMIT.globalMaxRequests) return false;

  for (const [key, bucket] of perIpRequests) {
    prune(bucket, RATE_LIMIT.ipWindowMs, now);
    if (!bucket.length) perIpRequests.delete(key);
  }
  const bucket = perIpRequests.get(ip) ?? [];
  if (bucket.length >= RATE_LIMIT.ipMaxRequests) return false;

  globalRequests.push(now);
  bucket.push(now);
  perIpRequests.set(ip, bucket);
  return true;
}

function resetRateLimits() {
  perIpRequests.clear();
  globalRequests.length = 0;
}

function isTooLarge(contentLength) {
  return /^\d+$/.test(contentLength ?? '') && Number(contentLength) > MAX_FILE_SIZE;
}

export { isAllowed, parseTarget, allowRateLimit, resetRateLimits, isTooLarge };
