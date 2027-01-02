import { Buffer } from 'node:buffer';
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

const BODY = Buffer.from('hello benchmark payload');
const CHUNKED_RES = Buffer.from(
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n17\r\nhello benchmark payload\r\n0\r\n\r\n',
);
const SAMPLE_ROUNDS = 7;

const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const summarize = (ops, p95) => ({
  opsPerSec: Math.round(median(ops)),
  p95Us: Number(median(p95).toFixed(2)),
});

function createSocket(bytes) {
  let sent = false;
  return {
    readable: new ReadableStream({
      pull(controller) {
        if (sent) return controller.close();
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
  const ops = [];
  const p95 = [];
  for (let r = 0; r < SAMPLE_ROUNDS; r++) {
    const samples = new Float64Array(iterations);
    const totalStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      await fn(i);
      samples[i] = (performance.now() - t0) * 1000;
    }
    ops.push(iterations / ((performance.now() - totalStart) / 1000));
    samples.sort();
    p95.push(samples[Math.floor(iterations * 0.95)]);
  }
  return summarize(ops, p95);
}

function benchSyncBatched(batches, batchSize, warmupBatches, fn) {
  for (let b = 0; b < warmupBatches; b++) {
    for (let i = 0; i < batchSize; i++) fn(b * batchSize + i);
  }
  const ops = [];
  const p95 = [];
  const totalOps = batches * batchSize;
  for (let r = 0; r < SAMPLE_ROUNDS; r++) {
    const samples = new Float64Array(batches);
    const totalStart = performance.now();
    for (let b = 0; b < batches; b++) {
      const base = b * batchSize;
      const t0 = performance.now();
      for (let i = 0; i < batchSize; i++) fn(base + i);
      samples[b] = ((performance.now() - t0) / batchSize) * 1000;
    }
    ops.push(totalOps / ((performance.now() - totalStart) / 1000));
    samples.sort();
    p95.push(samples[Math.floor(batches * 0.95)]);
  }
  return summarize(ops, p95);
}

const origDateNow = Date.now;
const origFetch = globalThis.fetch;
let fakeNow = 1_000_000;
Date.now = () => (fakeNow += 250);

try {
  globalThis.fetch = async () => new Response(BODY, {
    status: 200,
    headers: { 'content-length': String(BODY.byteLength), 'set-cookie': 'a=1' },
  });
  resetRateLimits();
  resetSocketFallback();
  const jsProxyFetch = await benchAsync(3000, 400, async i => {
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

  globalThis.fetch = async () => new Response('cf 525', { status: 525 });
  setSocketConnector(() => createSocket(CHUNKED_RES));
  resetRateLimits();
  resetSocketFallback();
  await (await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/warmup'))).arrayBuffer();
  const jsProxy525Socket = await benchAsync(2000, 300, async i => {
    const res = await worker.fetch(new Request('https://proxy.test/https://github.com/user/repo/raw/main/file', {
      headers: {
        'cf-connecting-ip': `10.1.${(i >> 8) & 255}.${i & 255}`,
        cookie: 'ignored=1',
        'user-agent': 'bench',
      },
    }));
    await res.arrayBuffer();
  });

  globalThis.fetch = async () => { throw new Error('should not fetch'); };
  resetRateLimits();
  const jsProxyReject403 = await benchAsync(6000, 600, async i => {
    const res = await worker.fetch(new Request('https://proxy.test/https://example.com/blocked', {
      headers: { 'cf-connecting-ip': `10.2.${(i >> 8) & 255}.${i & 255}` },
    }));
    await res.text();
  });

  resetRateLimits();
  const seedNow = 10_000_000;
  const ips = Array.from({ length: 1000 }, (_, i) => `198.51.${(i >> 8) & 255}.${i & 255}`);
  for (let i = 0; i < ips.length; i++) allowRateLimit(ips[i], seedNow + i * 50);
  let rlNow = seedNow + 60_000;
  const jsRateLimit1kIps = benchSyncBatched(2000, 500, 200, i => {
    rlNow += 250;
    allowRateLimit(ips[i % 1000], rlNow);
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
