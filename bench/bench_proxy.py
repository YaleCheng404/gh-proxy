import argparse
import asyncio
import json
import sys
import time
from functools import partial
from pathlib import Path
from statistics import median
from unittest.mock import patch

import httpx

SAMPLE_ROUNDS = 7
BODY = b"hello benchmark payload"
BODY_LEN = str(len(BODY))


def summarize(ops: list[float], p95: list[float]) -> dict[str, float]:
    return {"opsPerSec": round(median(ops)), "p95Us": round(median(p95), 2)}


async def bench_async(iterations: int, warmup: int, fn) -> dict[str, float]:
    for i in range(warmup):
        await fn(i)
    ops, p95 = [], []
    for _ in range(SAMPLE_ROUNDS):
        samples = [0.0] * iterations
        start = time.perf_counter()
        for i in range(iterations):
            t0 = time.perf_counter()
            await fn(i)
            samples[i] = (time.perf_counter() - t0) * 1_000_000
        ops.append(iterations / (time.perf_counter() - start))
        samples.sort()
        p95.append(samples[int(iterations * 0.95)])
    return summarize(ops, p95)


def bench_sync_batched(batches: int, batch_size: int, warmup_batches: int, fn) -> dict[str, float]:
    for b in range(warmup_batches):
        for i in range(batch_size):
            fn(b * batch_size + i)
    ops, p95 = [], []
    total_ops = batches * batch_size
    for _ in range(SAMPLE_ROUNDS):
        samples = [0.0] * batches
        start = time.perf_counter()
        for b in range(batches):
            base = b * batch_size
            t0 = time.perf_counter()
            for i in range(batch_size):
                fn(base + i)
            samples[b] = ((time.perf_counter() - t0) / batch_size) * 1_000_000
        ops.append(total_ops / (time.perf_counter() - start))
        samples.sort()
        p95.append(samples[int(batches * 0.95)])
    return summarize(ops, p95)


class StaticStream(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield BODY

    async def aclose(self) -> None:
        pass


async def run(root: Path) -> dict[str, dict[str, float]]:
    sys.path.insert(0, str(root))
    import app.main as main_mod

    fake_now = 1_000_000.0

    def next_monotonic() -> float:
        nonlocal fake_now
        fake_now += 0.25
        return fake_now

    upstream = partial(
        httpx.AsyncClient,
        transport=httpx.MockTransport(
            lambda _: httpx.Response(200, stream=StaticStream(), headers={"content-length": BODY_LEN, "set-cookie": "a=1"})
        ),
    )
    with patch.object(main_mod.httpx, "AsyncClient", upstream), patch.object(main_mod.time, "monotonic", next_monotonic):
        async with main_mod.app.router.lifespan_context(main_mod.app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=main_mod.app),
                base_url="http://bench.test",
            ) as client:
                main_mod.reset_rate_limits()
                py_proxy_get = await bench_async(
                    300,
                    60,
                    lambda i: client.get(
                        "/https://github.com/user/repo/blob/main/README.md",
                        headers={
                            "x-forwarded-for": f"10.0.{(i >> 8) & 255}.{i & 255}",
                            "cookie": "ignored=1",
                            "user-agent": "bench",
                        },
                    ),
                )
                main_mod.reset_rate_limits()
                py_proxy_reject_403 = await bench_async(
                    400,
                    80,
                    lambda i: client.get(
                        "/https://example.com/blocked",
                        headers={"x-forwarded-for": f"10.1.{(i >> 8) & 255}.{i & 255}"},
                    ),
                )

    main_mod.reset_rate_limits()
    seed_now = 10_000_000.0
    ips = [f"198.51.{(i >> 8) & 255}.{i & 255}" for i in range(1000)]
    for i, ip in enumerate(ips):
        main_mod.allow_request(ip, seed_now + i * 0.05)
    rl_now = seed_now + 60.0

    def rl_step(i: int) -> None:
        nonlocal rl_now
        rl_now += 0.25
        main_mod.allow_request(ips[i % 1000], rl_now)

    return {
        "py_proxy_get": py_proxy_get,
        "py_proxy_reject_403": py_proxy_reject_403,
        "py_rate_limit_1k_ips": bench_sync_batched(500, 50, 50, rl_step),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=".")
    print(json.dumps(asyncio.run(run(Path(parser.parse_args().root).resolve()))))
