import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const rootIdx = process.argv.indexOf('--root');
const root = path.resolve(rootIdx !== -1 ? process.argv[rootIdx + 1] : process.cwd());
const { default: worker, allowRateLimit, resetRateLimits, resetSocketFallback } = await import(
  pathToFileURL(path.join(root, 'index.js')).href
);
const { setSocketConnector } = await import(
  pathToFileURL(path.join(root, 'socket-fetch.js')).href
);

const BODY = new TextEncoder().encode('hello benchmark payload');
const CHUNKED_RES = new TextEncoder().encode(
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n17\r\nhello benchmark payload\r\n0\r\n\r\n',
);
const SAMPLE_ROUNDS = 5;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function createSocket(bytes) {
  let sent = false;
  return {
    readable: new ReadableStream({
      pull(controller) {
        if (sent) {
          controller.close();
          return;
        }
        sent = true;
        controller.enqueue(bytes);
      },
    }),
    writable: new WritableStream({ write() {} }),
    close() {},
  };
}

async function benchAsync(iterations, warmup, fn) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const opsList = [];
  const p95List = [];
  for (let r = 0; r < SAMPLE_ROUNDS; r++) {
    const samples = new Float64Array(iterations);
    const totalStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      await fn(i);
      samples[i] = (performance.now() - t0) * 1000;
    }
    const totalSec = (performance.now() - totalStart) / 1000;
    samples.sort();
    opsList.push(iterations / totalSec);
    p95List.push(samples[Math.floor(iterations * 0.95)]);
  }
  return {
    opsPerSec: Math.round(median(opsList)),
    p95Us: Number(median(p95List).toFixed(2)),
  };
}

function benchSync(iterations, warmup, fn) {
  for (let i = 0; i < warmup; i++) fn(i);
  const opsList = [];
  const p95List = [];
  for (let r = 0; r < SAMPLE_ROUNDS; r++) {
    const samples = new Float64Array(iterations);
    const totalStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      fn(i);
      samples[i] = (performance.now() - t0) * 1000;
    }
    const totalSec = (performance.now() - totalStart) / 1000;
    samples.sort();
    opsList.push(iterations / totalSec);
    p95List.push(samples[Math.floor(iterations * 0.95)]);
  }
  return {
    opsPerSec: Math.round(median(opsList)),
    p95Us: Number(median(p95List).toFixed(2)),
  };
}

const origDateNow = Date.now;
const origFetch = globalThis.fetch;
let fakeNow = 1_000_000;
Date.now = () => (fakeNow += 250);

try {
  // 1. Proxy GET hot path (entry validation + blob rewrite + header drop + mock fetch)
  globalThis.fetch = async () => new Response(BODY, {
    status: 200,
    headers: { 'content-length': String(BODY.byteLength), 'set-cookie': 'a=1' },
  });
  resetRateLimits();
  resetSocketFallback();
  const jsProxyFetch = await benchAsync(1500, 300, async i => {
    const res = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/blob/main/README.md', {
      headers: {
        'cf-connecting-ip': `10.0.${(i >> 8) & 255}.${i & 255}`,
        cookie: 'ignored=1',
        'x-forwarded-for': '127.0.0.1',
        'user-agent': 'bench',
      },
    }));
    await res.arrayBuffer();
  });

  // 2. Cached 525 socket fallback path
  globalThis.fetch = async () => new Response('cf 525', { status: 525 });
  setSocketConnector(() => createSocket(CHUNKED_RES));
  resetRateLimits();
  resetSocketFallback();
  await (await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/warmup'))).arrayBuffer();
  const jsProxy525Socket = await benchAsync(600, 120, async i => {
    const res = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/file', {
      headers: {
        'cf-connecting-ip': `10.1.${(i >> 8) & 255}.${i & 255}`,
        cookie: 'ignored=1',
        'user-agent': 'bench',
      },
    }));
    await res.arrayBuffer();
  });

  // 3. Rejected 403 target fast path
  globalThis.fetch = async () => { throw new Error('should not fetch'); };
  resetRateLimits();
  const jsProxyReject403 = await benchAsync(2000, 400, async i => {
    const res = await worker.fetch(new Request('https://proxy.test/https://example.com/blocked', {
      headers: { 'cf-connecting-ip': `10.2.${(i >> 8) & 255}.${i & 255}` },
    }));
    await res.text();
  });

  // 4. Rate limiter under 1,000 active distinct IP buckets (guards O(N) sweep regressions)
  resetRateLimits();
  const seedNow = 10_000_000;
  for (let i = 0; i < 1000; i++) {
    allowRateLimit(`198.51.${(i >> 8) & 255}.${i & 255}`, seedNow + i * 50);
  }
  let rlNow = seedNow + 60_000;
  const jsRateLimit1kIps = benchSync(20_000, 2000, i => {
    rlNow += 250;
    allowRateLimit(`198.51.${((i % 1000) >> 8) & 255}.${i % 1000}`, rlNow);
  });

  console.log(JSON.stringify({
    js_proxy_fetch: jsProxyFetch,
    js_proxy_525_socket: jsProxy525Socket,
    js_proxy_reject_403: jsProxyReject403,
    js_rate_limit_1k_ips: jsRateLimit1kIps,
  }));
} finally {
  Date.now = origDateNow;
  globalThis.fetch = origFetch;
  setSocketConnector(null);
}
