import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(BENCH_DIR, '..');
const BASELINE_PATH = path.join(BENCH_DIR, 'baseline.json');
const SNAPSHOT_FILES = ['index.js', 'socket-fetch.js', 'site.json', 'app/main.py'];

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
    if (spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0) return bin;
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
      tmpDir = mkdtempSync(path.join(base, 'gh-proxy-bench-'));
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

const pct = (curr, base) => {
  const diff = ((curr - base) / base) * 100;
  return `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`;
};

const { values } = parseArgs({
  options: {
    'update-baseline': { type: 'boolean', default: false },
    'compare-ref': { type: 'string' },
    'no-retry': { type: 'boolean', default: false },
    target: { type: 'string', default: 'all' },
    'max-ops-drop': { type: 'string', default: '0.15' },
    'max-p95-increase': { type: 'string', default: '0.20' },
    'p95-noise-us': { type: 'string', default: '5' },
  },
});
const target = values.target;
const maxOpsDrop = Number(values['max-ops-drop']);
const maxP95Increase = Number(values['max-p95-increase']);
const p95NoiseUs = Number(values['p95-noise-us']);

if (values['update-baseline']) {
  const results = runBench(REPO_ROOT, target);
  const existing = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) : {};
  const payload = {
    meta: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      updatedAt: new Date().toISOString().slice(0, 10),
      thresholds: { maxOpsDrop, maxP95Increase, p95NoiseUs },
    },
    results: { ...(target === 'all' ? {} : existing.results), ...results },
  };
  writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Updated ${path.relative(REPO_ROOT, BASELINE_PATH)}`);
  console.table(results);
} else {
  let tmpDir = null;
  try {
    const compareRef = values['compare-ref'];
    if (compareRef) {
      console.log(`Comparing working tree against git ref: ${compareRef}`);
      tmpDir = extractRefSnapshot(compareRef);
    }
    const evaluate = () => {
      const baseline = compareRef
        ? runBench(tmpDir, target)
        : JSON.parse(readFileSync(BASELINE_PATH, 'utf8')).results;
      const current = runBench(REPO_ROOT, target);
      const rows = {};
      let failed = false;
      for (const [name, curr] of Object.entries(current)) {
        const base = baseline[name];
        if (!base) {
          rows[name] = { 'base ops/s': '-', 'curr ops/s': curr.opsPerSec, 'ops Δ': 'NEW' };
          continue;
        }
        const ok = curr.opsPerSec >= base.opsPerSec * (1 - maxOpsDrop)
          && curr.p95Us <= Math.max(base.p95Us * (1 + maxP95Increase), base.p95Us + p95NoiseUs);
        if (!ok) failed = true;
        rows[name] = {
          'base ops/s': base.opsPerSec,
          'curr ops/s': curr.opsPerSec,
          'ops Δ': pct(curr.opsPerSec, base.opsPerSec),
          'base p95': `${base.p95Us.toFixed(1)}us`,
          'curr p95': `${curr.p95Us.toFixed(1)}us`,
          'p95 Δ': pct(curr.p95Us, base.p95Us),
          status: ok ? 'PASS' : 'FAIL',
        };
      }
      console.table(rows);
      return failed;
    };

    let failed = evaluate();
    if (failed && compareRef && !values['no-retry']) {
      console.log('Regression detected in compare-ref run; re-running once to confirm...');
      failed = evaluate();
    }
    if (failed) {
      console.error(`Benchmark regression threshold exceeded (maxOpsDrop=${maxOpsDrop * 100}%, maxP95Increase=${maxP95Increase * 100}%, noise=${p95NoiseUs}us).`);
      process.exitCode = 1;
    }
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}
