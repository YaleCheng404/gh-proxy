import argparse
import asyncio
import json
import sys
import time
from functools import partial
from pathlib import Path
from unittest.mock import patch

import httpx

SAMPLE_ROUNDS = 5
BODY = b"hello benchmark payload"
BODY_LEN = str(len(BODY))


def median(values: list[float]) -> float:
    s = sorted(values)
    return s[len(s) // 2]


async def bench_async(iterations: int, warmup: int, fn) -> dict[str, float]:
    for i in range(warmup):
        await fn(i)
    ops_list: list[float] = []
    p95_list: list[float] = []
    for _ in range(SAMPLE_ROUNDS):
        samples = [0.0] * iterations
        total_start = time.perf_counter()
        for i in range(iterations):
            t0 = time.perf_counter()
            await fn(i)
            samples[i] = (time.perf_counter() - t0) * 1_000_000
        total_sec = time.perf_counter() - total_start
        samples.sort()
        ops_list.append(iterations / total_sec)
        p95_list.append(samples[int(iterations * 0.95)])
    return {
        "opsPerSec": round(median(ops_list)),
        "p95Us": round(median(p95_list), 2),
    }


def bench_sync(iterations: int, warmup: int, fn) -> dict[str, float]:
    for i in range(warmup):
        fn(i)
    ops_list: list[float] = []
    p95_list: list[float] = []
    for _ in range(SAMPLE_ROUNDS):
        samples = [0.0] * iterations
        total_start = time.perf_counter()
        for i in range(iterations):
            t0 = time.perf_counter()
            fn(i)
            samples[i] = (time.perf_counter() - t0) * 1_000_000
        total_sec = time.perf_counter() - total_start
        samples.sort()
        ops_list.append(iterations / total_sec)
        p95_list.append(samples[int(iterations * 0.95)])
    return {
        "opsPerSec": round(median(ops_list)),
        "p95Us": round(median(p95_list), 2),
    }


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

    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=StaticStream(), headers={"content-length": BODY_LEN, "set-cookie": "a=1"})

    upstream = partial(httpx.AsyncClient, transport=httpx.MockTransport(respond))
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
    for i in range(1000):
        main_mod.allow_request(f"198.51.{(i >> 8) & 255}.{i & 255}", seed_now + i * 0.05)
    rl_now = seed_now + 60.0

    def rl_step(i: int) -> None:
        nonlocal rl_now
        rl_now += 0.25
        main_mod.allow_request(f"198.51.{((i % 1000) >> 8) & 255}.{i % 1000}", rl_now)

    py_rate_limit_1k_ips = bench_sync(10_000, 1000, rl_step)

    return {
        "py_proxy_get": py_proxy_get,
        "py_proxy_reject_403": py_proxy_reject_403,
        "py_rate_limit_1k_ips": py_rate_limit_1k_ips,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=".")
    args = parser.parse_args()
    print(json.dumps(asyncio.run(run(Path(args.root).resolve()))))


if __name__ == "__main__":
    main()
