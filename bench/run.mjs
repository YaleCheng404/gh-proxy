import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(BENCH_DIR, '..');
const BASELINE_PATH = path.join(BENCH_DIR, 'baseline.json');
const SNAPSHOT_FILES = ['index.js', 'socket-fetch.js', 'site.json', 'app/main.py'];

function parseArgs(argv) {
  const opts = {
    updateBaseline: false,
    compareRef: null,
    target: 'all',
    maxOpsDrop: 0.15,
    maxP95Increase: 0.20,
    p95NoiseUs: 5,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--compare-ref') opts.compareRef = argv[++i];
    else if (arg.startsWith('--compare-ref=')) opts.compareRef = arg.split('=', 2)[1];
    else if (arg.startsWith('--target=')) opts.target = arg.split('=', 2)[1];
    else if (arg.startsWith('--max-ops-drop=')) opts.maxOpsDrop = Number(arg.split('=', 2)[1]);
    else if (arg.startsWith('--max-p95-increase=')) opts.maxP95Increase = Number(arg.split('=', 2)[1]);
    else if (arg.startsWith('--p95-noise-us=')) opts.p95NoiseUs = Number(arg.split('=', 2)[1]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function findPython() {
  const candidates = [
    process.env.PYTHON,
    path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe'),
    path.join(REPO_ROOT, '.venv', 'bin', 'python'),
    'python3',
    'python',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (bin.includes(path.sep) && !existsSync(bin)) continue;
    const probe = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return bin;
  }
  throw new Error('Could not find a working Python interpreter');
}

function runJson(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: REPO_ROOT, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}\n${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1));
}

function runBench(root, target) {
  const results = {};
  if (target === 'all' || target === 'js') {
    Object.assign(results, runJson(process.execPath, [path.join(BENCH_DIR, 'bench-worker.mjs'), '--root', root]));
  }
  if (target === 'all' || target === 'python') {
    Object.assign(results, runJson(findPython(), [path.join(BENCH_DIR, 'bench_proxy.py'), '--root', root]));
  }
  return results;
}

function extractRefSnapshot(ref) {
  let tmpDir;
  for (const base of [os.tmpdir(), path.join(REPO_ROOT, '.wrangler')]) {
    try {
      const candidate = path.join(base, `gh-proxy-bench-${process.pid}-${Date.now()}`);
      mkdirSync(candidate, { recursive: true });
      tmpDir = candidate;
      break;
    } catch {}
  }
  if (!tmpDir) throw new Error('Failed to create temporary snapshot directory');

  for (const rel of SNAPSHOT_FILES) {
    const show = spawnSync('git', ['show', `${ref}:${rel}`], { cwd: REPO_ROOT, encoding: 'utf8' });
    if (show.status !== 0) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`git show ${ref}:${rel} failed: ${show.stderr}`);
    }
    const dest = path.join(tmpDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, show.stdout, 'utf8');
  }
  return tmpDir;
}

function pct(curr, base) {
  const diff = ((curr - base) / base) * 100;
  return `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.updateBaseline) {
    const results = runBench(REPO_ROOT, opts.target);
    const existing = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) : {};
    const payload = {
      meta: {
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        updatedAt: new Date().toISOString().slice(0, 10),
        thresholds: {
          maxOpsDrop: opts.maxOpsDrop,
          maxP95Increase: opts.maxP95Increase,
          p95NoiseUs: opts.p95NoiseUs,
        },
      },
      results: { ...(opts.target === 'all' ? {} : existing.results), ...results },
    };
    writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(`Updated ${path.relative(REPO_ROOT, BASELINE_PATH)}`);
    for (const [name, m] of Object.entries(results)) {
      console.log(`  ${name.padEnd(22)} ${String(m.opsPerSec).padStart(9)} ops/s  p95=${m.p95Us.toFixed(2)} us`);
    }
    return;
  }

  let baseline;
  let tmpDir = null;
  try {
    if (opts.compareRef) {
      console.log(`Comparing working tree against git ref: ${opts.compareRef}`);
      tmpDir = extractRefSnapshot(opts.compareRef);
      baseline = runBench(tmpDir, opts.target);
    } else {
      baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')).results;
    }

    const current = runBench(REPO_ROOT, opts.target);
    let failed = false;
    console.log(
      'scenario'.padEnd(22),
      'base ops/s'.padStart(11),
      'curr ops/s'.padStart(11),
      'ops Δ'.padStart(8),
      'base p95'.padStart(10),
      'curr p95'.padStart(10),
      'p95 Δ'.padStart(8),
      'status',
    );
    for (const [name, curr] of Object.entries(current)) {
      const base = baseline[name];
      if (!base) {
        console.log(name.padEnd(22), '-'.padStart(11), String(curr.opsPerSec).padStart(11), 'NEW'.padStart(8));
        continue;
      }
      const opsFloor = base.opsPerSec * (1 - opts.maxOpsDrop);
      const p95Ceil = Math.max(base.p95Us * (1 + opts.maxP95Increase), base.p95Us + opts.p95NoiseUs);
      const ok = curr.opsPerSec >= opsFloor && curr.p95Us <= p95Ceil;
      if (!ok) failed = true;
      console.log(
        name.padEnd(22),
        String(base.opsPerSec).padStart(11),
        String(curr.opsPerSec).padStart(11),
        pct(curr.opsPerSec, base.opsPerSec).padStart(8),
        `${base.p95Us.toFixed(1)}us`.padStart(10),
        `${curr.p95Us.toFixed(1)}us`.padStart(10),
        pct(curr.p95Us, base.p95Us).padStart(8),
        ok ? 'PASS' : 'FAIL',
      );
    }

    if (failed) {
      console.error(
        `Benchmark regression threshold exceeded (maxOpsDrop=${opts.maxOpsDrop * 100}%, maxP95Increase=${opts.maxP95Increase * 100}%, noise=${opts.p95NoiseUs}us).`,
      );
      process.exitCode = 1;
    }
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
