"""Measure the shipped Drive storage Worker's wasm size, cold start and warm CPU.

`hosted` deploys one built Worker to an isolated workers.dev site, deploys 30
successive versions of it to read the platform-reported Worker Startup Time and
the client-measured first-request cost, then reads Cloudflare's own CPU time
for a baseline route and for a synthetic SigV4 presign loop. It always deletes
the site and checks that it is gone. `local` runs the same request path against
`wrangler dev --local` and needs no credentials. `compare` renders two reports
as one before/after table. `cleanup` deletes the sites of one run if the
measuring process was killed. Synthetic data only. No AI, stdlib only.

Resources are ts-riaklo-<key>-api and ts-riaklo-<key>-front. The key starts with
`drive` so the hourly sweep (`--key-prefix drive`) also collects them if a run
dies. The site has no database: it writes no D1 rows.
"""

import argparse
import copy
import gzip
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
import uuid

from test_site_sweep import CF, http

ROOT = Path(__file__).resolve().parents[2]
WRANGLER = Path(os.environ.get("DRIVE_WRANGLER", ROOT / "web/node_modules/.bin/wrangler"))
KEY = re.compile(r"drive[a-z0-9]{1,27}")
RUN_ID = re.compile(r"[A-Za-z0-9._-]{1,40}")
SUBDOMAIN = re.compile(r"[a-z0-9-]+")
COMMIT = re.compile(r"[0-9a-f]{40}")
ROLES = ("api", "front")
MARKER = "WASM_SIZE_RUN"
USER_AGENT = "WasmColdStart/1.0"
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
STARTUP = re.compile(r"Worker Startup Time:\s*([0-9]+(?:\.[0-9]+)?)\s*ms")
VERSION = re.compile(r"Current Version ID:\s*([0-9a-fA-F-]{36})")
BUCKET, REGION, ENDPOINT = "wasm-size-fixture", "test", "https://s3.invalid"
MIN_VALID = 0.8

# A front Worker for the warm CPU figure. It is only a loop of internal fetches
# to the storage Worker over a service binding, the way the web Worker calls it.
FRONT_SOURCE = """\
// Synthetic fixture. Loops internal fetches to the Drive storage Worker.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return env.API.fetch("https://storage.internal/health");
    }
    if (url.pathname === "/presign") {
      const wanted = Number.parseInt(url.searchParams.get("n") ?? "1", 10);
      const n = Number.isInteger(wanted) ? Math.min(Math.max(wanted, 1), 40) : 1;
      let ok = 0;
      for (let i = 0; i < n; i += 1) {
        const response = await env.API.fetch(`https://storage.internal/objects/${crypto.randomUUID()}`);
        const body = await response.text();
        if (response.status === 200 && body.startsWith('"https://') && body.includes("X-Amz-Signature=")) ok += 1;
      }
      return Response.json({ requested: n, ok }, { status: ok === n ? 200 : 502 });
    }
    return new Response("ok");
  },
};
"""

OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def pause(seconds):
    time.sleep(seconds)


def note(message):
    print(message, flush=True)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a") as out:
            print(message, file=out)


# ---------------------------------------------------------------- statistics


def percentile(values, q):
    """Linear interpolation between closest ranks, q in 0..100. None if empty."""
    data = sorted(values)
    if not data:
        return None
    rank = (len(data) - 1) * q / 100
    low, high = math.floor(rank), math.ceil(rank)
    return data[low] + (data[high] - data[low]) * (rank - low)


def strip_ansi(text):
    return ANSI.sub("", text)


def parse_startup_ms(output):
    """Wrangler prints `Worker Startup Time: N ms` after an upload. It prints
    nothing when the API reports no startup time, so absence means unknown."""
    found = STARTUP.findall(strip_ansi(output))
    return float(found[-1]) if found else None


def parse_version_id(output):
    found = VERSION.findall(strip_ansi(output))
    return found[-1].lower() if found else None


def health_sha(body):
    try:
        value = json.loads(body)
    except (ValueError, TypeError):
        return None
    return value.get("sha") if isinstance(value, dict) else None


def measure_wasm(path):
    data = Path(path).read_bytes()
    return {"raw_bytes": len(data), "gzip9_bytes": len(gzip.compress(data, 9, mtime=0))}


# -------------------------------------------------------------------- config


def check_config(config, role):
    """Refuse anything that is not a workers.dev-only Worker with Logs and Traces on."""
    if not re.fullmatch(rf"ts-riaklo-{KEY.pattern}-{role}", config.get("name", "")):
        raise RuntimeError(f"Unexpected {role} Worker name")
    if config.get("workers_dev") is not True or config.get("preview_urls") is not False:
        raise RuntimeError(f"The {role} Worker must use workers.dev without preview URLs")
    if config.get("routes") != [] or "route" in config or "custom_domain" in json.dumps(config):
        raise RuntimeError(f"The {role} Worker must have no routes or custom domain")
    observability = config.get("observability") or {}
    logs, traces = observability.get("logs") or {}, observability.get("traces") or {}
    if (observability.get("enabled") is not True or logs.get("enabled") is not True
            or traces.get("enabled") is not True or observability.get("redact_query_string") is not True
            or logs.get("invocation_logs") is not False):
        raise RuntimeError(f"The {role} Worker must keep Workers Logs and Traces on with query redaction")


def read_base(path):
    base = tomllib.loads(Path(path).read_text())
    if "transfers" not in base.get("env", {}):
        raise RuntimeError("The Worker config has no env.transfers section to copy")
    return base


def api_config(base, *, key, main, sha, run_id):
    """The storage Worker, shaped like [env.transfers] but with workers.dev on and no tail consumer."""
    config = copy.deepcopy(base["env"]["transfers"])
    config.pop("tail_consumers", None)
    config.update(
        name=f"ts-riaklo-{key}-api", main=str(main), compatibility_date=base["compatibility_date"],
        workers_dev=True, preview_urls=False, routes=[], find_additional_modules=True,
    )
    config["vars"] = {
        **config["vars"], "GIT_SHA": sha, "KOFRA_TENANT_ENABLED": "true", "KOFRA_S3_PREFIX": f"lanes/{key}",
        "KOFRA_BUCKET": BUCKET, "KOFRA_REGION": REGION, "KOFRA_ENDPOINT": ENDPOINT,
        "BETA_LIMITS_ENABLED": "false", MARKER: run_id,
    }
    check_config(config, "api")
    return config


def front_config(api, *, main):
    config = {
        "name": api["name"].removesuffix("-api") + "-front", "main": str(main),
        "compatibility_date": api["compatibility_date"], "workers_dev": True, "preview_urls": False,
        "routes": [], "observability": copy.deepcopy(api["observability"]),
        "services": [{"binding": "API", "service": api["name"]}],
        "vars": {MARKER: api["vars"][MARKER]},
    }
    check_config(config, "front")
    return config


def synthetic_secrets():
    """Random, clearly synthetic S3 credentials. The endpoint is unroutable."""
    return {"KOFRA_ACCESS_KEY_ID": "synthetic" + secrets.token_hex(8),
            "KOFRA_SECRET_ACCESS_KEY": "synthetic" + secrets.token_hex(16)}


def write_json(path, value, private=False):
    path = Path(path)
    if private:
        path.touch(mode=0o600)
    path.write_text(json.dumps(value))
    return path


def stage(build_dir, directory):
    """Copy exactly the two files the release ships, so no extra module is uploaded."""
    build = Path(build_dir)
    api = Path(directory) / "api"
    front = Path(directory) / "front"
    api.mkdir()
    front.mkdir()
    for name in ("index.js", "index_bg.wasm"):
        if not (build / name).is_file():
            raise RuntimeError(f"{build / name} is missing; build the Worker first")
        shutil.copy2(build / name, api / name)
    (front / "front.mjs").write_text(FRONT_SOURCE)
    return api / "index.js", front / "front.mjs"


# ---------------------------------------------------------------------- HTTP


def timed_get(url, timeout=20):
    """(status, body, milliseconds). Status 0 means no HTTP answer."""
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache"})
    start = time.perf_counter()
    try:
        with OPENER.open(request, timeout=timeout) as response:
            status, body = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, body = error.code, error.read()
    except (urllib.error.URLError, TimeoutError, OSError):
        status, body = 0, b""
    return status, body, (time.perf_counter() - start) * 1000


def wait_until_serving(url, *, expect=None, seconds=90, get=timed_get, sleep=pause, clock=time.monotonic):
    deadline = clock() + seconds
    while True:
        status, body, _ = get(url)
        if status == 200 and (expect is None or expect(body)):
            return
        if clock() > deadline:
            raise RuntimeError(f"{url.split('?')[0]} did not serve the expected response (last HTTP {status})")
        sleep(2)


# --------------------------------------------------------------- cold starts


def cold_cycle(health_url, sha, *, warm_n, wait_s, get=timed_get, sleep=pause, clock=time.monotonic):
    """The first request that reaches the new version, then warm requests.

    Requests keep going until /health reports the expected sha: the previous
    version may still answer for a few seconds, and those answers are not cold.
    """
    deadline = clock() + wait_s
    while True:
        status, body, cold = get(health_url)
        if status == 200 and health_sha(body) == sha:
            break
        if clock() > deadline:
            return {"error": f"the new version was not served within {wait_s} s (last HTTP {status})"}
        sleep(0.5)
    warm = []
    for _ in range(warm_n):
        status, body, elapsed = get(health_url)
        if status != 200 or health_sha(body) != sha:
            return {"error": f"a warm request returned HTTP {status} or another version"}
        warm.append(elapsed)
    median = percentile(warm, 50)
    return {"cold_ms": cold, "warm_median_ms": median, "delta_ms": max(0.0, cold - median)}


def run_cold(runs, deploy, health_url, *, warm_n=10, wait_s=60, get=timed_get, sleep=pause, clock=time.monotonic, log=print):
    """`deploy(i)` publishes version i and returns (sha, startup_ms or None, version id or None)."""
    samples, failures, versions = [], [], []
    for i in range(runs):
        sha, startup, version = deploy(i)
        versions.append(version)
        sample = {"startup_ms": startup}
        if startup is None:
            failures.append(f"run {i + 1}: wrangler printed no Worker Startup Time")
        cycle = cold_cycle(health_url, sha, warm_n=warm_n, wait_s=wait_s, get=get, sleep=sleep, clock=clock)
        if "error" in cycle:
            failures.append(f"run {i + 1}: {cycle['error']}")
        else:
            sample.update(cycle)
        samples.append(sample)
        log(f"cold run {i + 1}/{runs}: startup {startup} ms, delta {sample.get('delta_ms')}")
    return summarize_cold(samples, failures, versions, runs)


def summarize_cold(samples, failures, versions, runs):
    startup = [s["startup_ms"] for s in samples if s.get("startup_ms") is not None]
    delta = [s["delta_ms"] for s in samples if "delta_ms" in s]
    wall = [s["cold_ms"] for s in samples if "cold_ms" in s]
    known = [v for v in versions if v]
    problems = list(failures)
    if known and len(set(known)) != len(known):
        problems.append("two runs reported the same version id, so some deploys did not create a new version")
    need = math.ceil(MIN_VALID * runs)
    if len(startup) < need:
        problems.append(f"only {len(startup)} of {runs} Worker Startup Time readings are available")
    if len(delta) < need:
        problems.append(f"only {len(delta)} of {runs} first-request timings are available")
    return {
        "runs": runs, "startup_n": len(startup), "startup_p50_ms": percentile(startup, 50),
        "startup_p95_ms": percentile(startup, 95), "delta_n": len(delta),
        "delta_p50_ms": percentile(delta, 50), "delta_p95_ms": percentile(delta, 95),
        "first_request_p50_ms": percentile(wall, 50), "first_request_p95_ms": percentile(wall, 95),
        "version_ids": versions, "samples": samples, "problems": problems,
    }


# ----------------------------------------------------------------- analytics


def iso(timestamp):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(timestamp))


def invocation_stats(script, start, end, *, account, token, post=http):
    """Requests and CPU time quantiles (microseconds) for one Worker script and window."""
    query = """query($account: String!, $script: String!, $start: Time!, $end: Time!) {
      viewer { accounts(filter: {accountTag: $account}) {
        workersInvocationsAdaptive(limit: 10, filter: {scriptName: $script, datetime_geq: $start, datetime_leq: $end}) {
          sum { requests subrequests errors } quantiles { cpuTimeP50 cpuTimeP99 }
        } } } }"""
    try:
        status, body = post("POST", f"{CF}/graphql", token, {
            "query": query, "variables": {"account": account, "script": script, "start": start, "end": end},
        })
    except OSError:
        return {"unavailable": "GraphQL request failed"}
    try:
        groups = body["data"]["viewer"]["accounts"][0]["workersInvocationsAdaptive"]
        p50 = [g["quantiles"]["cpuTimeP50"] for g in groups if g["sum"]["requests"]]
        p99 = [g["quantiles"]["cpuTimeP99"] for g in groups if g["sum"]["requests"]]
        return {"requests": sum(g["sum"]["requests"] for g in groups),
                "errors": sum(g["sum"]["errors"] for g in groups),
                "cpu_p50_us": max(p50, default=None), "cpu_p99_us": max(p99, default=None)}
    except (KeyError, TypeError, IndexError):
        return {"unavailable": f"GraphQL HTTP {status}"}


def settle_stats(fetch, expected, *, seconds=900, interval=30, sleep=pause, clock=time.monotonic):
    """Poll until the analytics have counted every request we sent, within a bound."""
    deadline = clock() + seconds
    latest = {"unavailable": "no reading"}
    while True:
        latest = fetch()
        if "unavailable" not in latest and latest["requests"] >= expected:
            return {**latest, "expected_requests": expected, "complete": True}
        if clock() > deadline:
            return {**latest, "expected_requests": expected, "complete": False}
        sleep(interval)


def cpu_ms(stats, key):
    value = stats.get(key) if stats else None
    return None if value is None else value / 1000


def warm_section(stats, sent):
    stats = stats or {"unavailable": "not measured"}
    return {
        "requests_sent": sent, "analytics_requests": stats.get("requests"),
        "complete": stats.get("complete", False), "cpu_p50_ms": cpu_ms(stats, "cpu_p50_us"),
        "cpu_p99_ms": cpu_ms(stats, "cpu_p99_us"), "unavailable": stats.get("unavailable"),
    }


def drive_requests(urls, *, check, get=timed_get, timeout=30):
    """Sequential requests. Returns how many failed `check(status, body)`."""
    failed = 0
    for url in urls:
        status, body, _ = get(url, timeout)
        failed += not check(status, body)
    return failed


# ---------------------------------------------------------------- Cloudflare


class Cloud:
    def __init__(self, token, account, send=http):
        self.token, self.account, self.send = token, account, send

    def call(self, method, path):
        """(HTTP status, JSON). Status 0 means no answer, which callers treat as a failure."""
        try:
            return self.send(method, f"{CF}/accounts/{self.account}/{path}", self.token)
        except OSError:
            return 0, {}

    def subdomain(self):
        status, body = self.call("GET", "workers/subdomain")
        value = (body.get("result") or {}).get("subdomain", "") if status == 200 else ""
        if not SUBDOMAIN.fullmatch(value or ""):
            raise RuntimeError(f"The Cloudflare account has no readable workers.dev subdomain (HTTP {status})")
        return value

    def settings(self, name):
        return self.call("GET", f"workers/scripts/{name}/settings")

    def delete(self, name):
        status, _ = self.call("DELETE", f"workers/scripts/{name}?force=true")
        if status not in (200, 204, 404):
            raise RuntimeError(f"Deleting {name} returned HTTP {status}")


def ensure_absent(cloud, names):
    """Refuse a name that exists, and any answer other than a clean 404."""
    for name in names:
        status, _ = cloud.settings(name)
        if status != 404:
            raise RuntimeError(f"{name} already exists or could not be checked (HTTP {status}); not touching it. "
                               "Wait for the hourly sweep or run the sweep with --only for this key.")


def owned_by(settings, run_id):
    result = settings.get("result") if isinstance(settings, dict) else None
    bindings = (result or {}).get("bindings") or []
    return any(isinstance(b, dict) and b.get("name") == MARKER and b.get("text") == run_id for b in bindings)


def delete_and_verify(cloud, names, subdomain, *, get=timed_get, sleep=pause, tries=12):
    """Delete each Worker (last created first), then require HTTP 404 from the
    script settings and from its workers.dev address. Raises with every failure."""
    errors = []
    for name in names:
        try:
            cloud.delete(name)
        except (RuntimeError, OSError) as error:
            errors.append(str(error))
    for name in names:
        for attempt in range(tries):
            status, _ = cloud.settings(name)
            if status == 404:
                break
            sleep(5)
        else:
            errors.append(f"{name} settings still answer HTTP {status}")
        if subdomain:
            url = f"https://{name}.{subdomain}.workers.dev/"
            for attempt in range(20):
                status, _, _ = get(url, 10)
                if status == 404:
                    break
                sleep(3)
            else:
                errors.append(f"{name} on workers.dev still answers HTTP {status}")
    if errors:
        raise RuntimeError("Test site cleanup failed: " + "; ".join(errors))


# ------------------------------------------------------------------ wrangler


def redact(text, *sensitive):
    for value in sensitive:
        if value:
            text = text.replace(value, "***")
    return text


def wrangler_env():
    return {**os.environ, "WRANGLER_SEND_METRICS": "false", "NO_COLOR": "1", "FORCE_COLOR": "0", "CI": "true"}


def wrangler_deploy(config, secrets_file, *, cwd, runner=subprocess.run, attempts=2, sleep=pause):
    """Upload without bundling. Returns Wrangler's combined output."""
    last = ""
    for attempt in range(attempts):
        try:
            result = runner([str(WRANGLER), "deploy", "--no-bundle", "--config", str(config), "--secrets-file", str(secrets_file)],
                            cwd=cwd, capture_output=True, text=True, timeout=300, env=wrangler_env())
        except subprocess.TimeoutExpired:
            last = "wrangler deploy timed out after 300 s"
        else:
            output = (result.stdout or "") + "\n" + (result.stderr or "")
            if result.returncode == 0:
                return output
            last = output
        if attempt + 1 < attempts:
            sleep(5)
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    raise RuntimeError("wrangler deploy failed: " + redact(strip_ansi(last)[-800:], token))


# -------------------------------------------------------------------- hosted


def new_report(args, mode, commit):
    return {"mode": mode, "label": args.label, "commit": commit, "key": args.key, "runs": args.runs,
            "problems": [], "cleanup": "not needed"}


def measure(args, report, cloud, subdomain, created, directory, sleep=pause):
    key, commit, run_id = args.key, args.commit, args.run_id
    base = read_base(Path(args.build_dir).parent / "wrangler.toml")
    api_main, front_main = stage(args.build_dir, directory)
    report["size"] = measure_wasm(api_main.with_name("index_bg.wasm"))
    credentials = write_json(Path(directory) / "secrets.json", synthetic_secrets(), private=True)
    cwd = Path(directory)
    api_name = f"ts-riaklo-{key}-api"
    front_name = f"ts-riaklo-{key}-front"
    api_url = f"https://{api_name}.{subdomain}.workers.dev"
    front_url = f"https://{front_name}.{subdomain}.workers.dev"

    def deploy_api(sha):
        config = api_config(base, key=key, main=api_main, sha=sha, run_id=run_id)
        report.setdefault("observability", config["observability"])
        path = write_json(cwd / "api.json", config)
        return wrangler_deploy(path, credentials, cwd=cwd)

    created.append(api_name)
    deploy_api("warmup")
    wait_until_serving(f"{api_url}/health", expect=lambda body: health_sha(body) == "warmup")
    print(f"Deployed the {args.label} API Worker; measuring {args.runs} successive versions.", flush=True)

    def deploy_version(i):
        sha = f"{commit[:12]}-{i:02d}"
        output = deploy_api(sha)
        return sha, parse_startup_ms(output), parse_version_id(output)

    report["cold"] = run_cold(args.runs, deploy_version, f"{api_url}/health", warm_n=10, wait_s=60, log=print)
    report["problems"] += report["cold"].pop("problems")
    final_sha = f"{commit[:12]}-{args.runs - 1:02d}"

    created.append(front_name)
    api = api_config(base, key=key, main=api_main, sha=final_sha, run_id=run_id)
    front_path = write_json(cwd / "front.json", front_config(api, main=front_main))
    wrangler_deploy(front_path, credentials, cwd=cwd)
    wait_until_serving(f"{front_url}/", expect=lambda body: body == b"ok")

    sleep(5)
    health_start = time.time()
    failed = drive_requests([f"{api_url}/health"] * args.baseline_requests,
                            check=lambda status, body: status == 200 and health_sha(body) == final_sha)
    health_end = time.time()
    sleep(10)
    presign_start = time.time()
    failed_presign = drive_requests([f"{front_url}/presign?n={args.presigns}"] * args.presign_requests,
                                    check=lambda status, body: status == 200)
    presign_end = time.time()
    if failed or failed_presign:
        report["problems"].append(f"{failed} baseline and {failed_presign} presign requests failed")

    account, token = cloud.account, cloud.token
    plans = {
        "health": (api_name, health_start, health_end, args.baseline_requests),
        "presign": (api_name, presign_start, presign_end, args.presign_requests * args.presigns),
        "presign_front": (front_name, presign_start, presign_end, args.presign_requests),
    }
    report["warm"] = {}
    deadline = time.monotonic() + args.analytics_wait  # one bound for all three readings
    for name, (script, start, end, expected) in plans.items():
        stats = settle_stats(
            lambda script=script, start=start, end=end: invocation_stats(
                script, iso(start - 3), iso(end + 3), account=account, token=token),
            expected, seconds=max(0, deadline - time.monotonic()), sleep=sleep)
        report["warm"][name] = warm_section(stats, expected)
        if not stats.get("complete") and name != "presign_front":
            report["problems"].append(f"Cloudflare analytics for {name} counted {stats.get('requests')} of "
                                      f"{expected} requests before the deadline ({stats.get('unavailable', 'reading')})")


def on_terminate(signum, frame):
    raise KeyboardInterrupt


def hosted(args):
    token, account = os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not token or not account:
        raise SystemExit("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required")
    validate(args)
    if not WRANGLER.is_file():
        raise SystemExit(f"Wrangler not found at {WRANGLER}; set DRIVE_WRANGLER")
    signal.signal(signal.SIGTERM, on_terminate)
    signal.signal(signal.SIGINT, on_terminate)
    cloud = Cloud(token, account)
    subdomain = cloud.subdomain()
    names = [f"ts-riaklo-{args.key}-{role}" for role in ROLES]
    ensure_absent(cloud, names)
    report = new_report(args, "hosted", args.commit)
    report["wrangler"] = wrangler_version()
    created = []
    try:
        with tempfile.TemporaryDirectory(prefix="wasm-cold-") as directory:
            measure(args, report, cloud, subdomain, created, directory)
    except Exception as error:
        report["problems"].append(f"{type(error).__name__}: {redact(str(error), token, account)}")
    finally:
        # A cancelled job sends SIGINT and then SIGTERM a few seconds later; cleanup must finish.
        for number in (signal.SIGINT, signal.SIGTERM):
            signal.signal(number, signal.SIG_IGN)
        try:
            if created:
                delete_and_verify(cloud, list(reversed(created)), subdomain)
                report["cleanup"] = "deleted the test Workers and verified HTTP 404 from the API and workers.dev"
        except Exception as error:
            report["cleanup"] = "FAILED"
            report["problems"].append(redact(str(error), token, account))
        Path(args.out).write_text(json.dumps(report, indent=2))
    print(render_side(report), flush=True)
    print(f"Measured {args.label} at {args.commit[:9]}: {len(report['problems'])} problems.", flush=True)
    return 1 if report["problems"] else 0


def cleanup(args):
    """Delete this run's Workers if the measuring process died. Only Workers
    carrying this run's marker variable are touched."""
    token, account = os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not token or not account:
        raise SystemExit("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required")
    if not RUN_ID.fullmatch(args.run_id):
        raise SystemExit("run id must be letters, digits, dot, dash or underscore")
    cloud = Cloud(token, account)
    subdomain = cloud.subdomain()
    failed = False
    for key in args.keys:
        if not KEY.fullmatch(key):
            raise SystemExit(f"{key} is not a Drive test site key")
        mine = []
        for role in ROLES:
            name = f"ts-riaklo-{key}-{role}"
            status, body = cloud.settings(name)
            if status == 404:
                print(f"{name}: absent")
            elif status == 200 and owned_by(body, args.run_id):
                mine.append(name)
            elif status == 200:
                print(f"{name}: exists but belongs to another run; leaving it for the sweep")
            else:
                print(f"{name}: could not be checked (HTTP {status})")
                failed = True
        if mine:
            try:
                delete_and_verify(cloud, list(reversed(mine)), subdomain)
                print(f"deleted {', '.join(mine)} and verified HTTP 404")
            except RuntimeError as error:
                print(error)
                failed = True
    return 1 if failed else 0


def validate(args):
    if not KEY.fullmatch(args.key):
        raise SystemExit("key must be lowercase letters and digits starting with drive (at most 32 characters)")
    if not COMMIT.fullmatch(args.commit):
        raise SystemExit("commit must be a full lowercase commit SHA")
    if not RUN_ID.fullmatch(args.run_id):
        raise SystemExit("run id must be letters, digits, dot, dash or underscore")
    if not 1 <= args.runs <= 30:
        raise SystemExit("runs must be 1 to 30")
    if not 1 <= args.presigns <= 40 or not 1 <= args.presign_requests <= 200 or not 1 <= args.baseline_requests <= 600:
        raise SystemExit("request counts are outside the allowed range")


def wrangler_version():
    try:
        out = subprocess.run([str(WRANGLER), "--version"], capture_output=True, text=True, timeout=60, env=wrangler_env())
        return strip_ansi(out.stdout).strip().splitlines()[-1]
    except (OSError, subprocess.SubprocessError, IndexError):
        return "unknown"


# --------------------------------------------------------------------- local


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def local(args):
    """The same request path against `wrangler dev --local`. No credentials, no analytics."""
    if not WRANGLER.is_file():
        raise SystemExit(f"Wrangler not found at {WRANGLER}; set DRIVE_WRANGLER")
    report = new_report(args, "local", args.commit)
    report["wrangler"] = wrangler_version()
    with tempfile.TemporaryDirectory(prefix="wasm-cold-local-") as directory:
        directory = Path(directory)
        base = read_base(Path(args.build_dir).parent / "wrangler.toml")
        api_main, front_main = stage(args.build_dir, directory)
        report["size"] = measure_wasm(api_main.with_name("index_bg.wasm"))
        api = api_config(base, key=args.key, main=api_main, sha="local", run_id=args.run_id)
        front = front_config(api, main=front_main)
        # `wrangler dev` reads secrets from a .dev.vars file beside each config.
        (directory / "api").joinpath(".dev.vars").write_text(
            "".join(f"{name}={value}\n" for name, value in synthetic_secrets().items()))
        api_path = write_json(directory / "api" / "api.json", api)
        front_path = write_json(directory / "front" / "front.json", front)
        port = free_port()
        base_url = f"http://127.0.0.1:{port}"
        log = (directory / "dev.log").open("w+")
        proc = subprocess.Popen(
            [str(WRANGLER), "dev", "--local", "-c", str(front_path), "-c", str(api_path), "--ip", "127.0.0.1",
             "--port", str(port), "--persist-to", str(directory / "state"), "--show-interactive-dev-session=false"],
            cwd=directory, stdout=log, stderr=subprocess.STDOUT, env=wrangler_env(), start_new_session=True)
        try:
            wait_until_serving(f"{base_url}/health", expect=lambda body: health_sha(body) == "local", seconds=180)
            # No second version exists locally: the cold sample is the first request that reaches it.
            report["cold"] = run_cold(args.runs, lambda i: ("local", None, None), f"{base_url}/health",
                                      warm_n=10, wait_s=30, log=print)
            report["cold"]["problems"] = []
            failed = drive_requests([f"{base_url}/health"] * args.baseline_requests,
                                    check=lambda status, body: status == 200 and health_sha(body) == "local")
            failed_presign = drive_requests([f"{base_url}/presign?n={args.presigns}"] * args.presign_requests,
                                            check=lambda status, body: status == 200 and json.loads(body)["ok"] == args.presigns)
            report["warm"] = {"health": {"requests_sent": args.baseline_requests, "failed": failed},
                              "presign": {"requests_sent": args.presign_requests * args.presigns, "failed": failed_presign}}
            if failed or failed_presign:
                report["problems"].append(f"{failed} baseline and {failed_presign} presign requests failed")
        except Exception:
            log.seek(0)
            print(log.read()[-4000:])
            raise
        finally:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(proc.pid, sig)
                except ProcessLookupError:
                    break
                try:
                    proc.wait(timeout=10)
                    break
                except subprocess.TimeoutExpired:
                    continue
            log.close()
    Path(args.out).write_text(json.dumps(report, indent=2))
    print(render_side(report), flush=True)
    return 1 if report["problems"] else 0


# ----------------------------------------------------------------- rendering

METRICS = (
    ("Wasm size, raw (bytes)", ("size", "raw_bytes"), "int"),
    ("Wasm size, gzip -9 (bytes)", ("size", "gzip9_bytes"), "int"),
    ("Worker Startup Time p50 (ms, platform-reported)", ("cold", "startup_p50_ms"), "ms"),
    ("Worker Startup Time p95 (ms, platform-reported)", ("cold", "startup_p95_ms"), "ms"),
    ("First request minus warm median p50 (ms, client-measured)", ("cold", "delta_p50_ms"), "ms"),
    ("First request minus warm median p95 (ms, client-measured)", ("cold", "delta_p95_ms"), "ms"),
    ("Warm CPU per /health request p50 (ms, Cloudflare analytics)", ("warm", "health", "cpu_p50_ms"), "cpu"),
    ("Warm CPU per /health request p99 (ms, Cloudflare analytics)", ("warm", "health", "cpu_p99_ms"), "cpu"),
    ("Warm CPU per SigV4 presign p50 (ms, Cloudflare analytics)", ("warm", "presign", "cpu_p50_ms"), "cpu"),
    ("Warm CPU per SigV4 presign p99 (ms, Cloudflare analytics)", ("warm", "presign", "cpu_p99_ms"), "cpu"),
)


def dig(report, path):
    value = report
    for part in path:
        if not isinstance(value, dict) or part not in value:
            return None
        value = value[part]
    return value if isinstance(value, (int, float)) else None


def fmt(value, kind):
    if value is None:
        return "n/a"
    return {"int": f"{value:,.0f}", "ms": f"{value:.1f}", "cpu": f"{value:.3f}"}[kind]


def delta(before, after, kind):
    if before is None or after is None:
        return "n/a", "n/a"
    change = after - before
    text = {"int": f"{change:+,.0f}", "ms": f"{change:+.1f}", "cpu": f"{change:+.3f}"}[kind]
    return text, (f"{change / before * 100:+.1f}%" if before else "n/a")


def details(report):
    if not report:
        return "not measured"
    cold, warm = report.get("cold") or {}, report.get("warm") or {}
    parts = [f"mode {report.get('mode')}", f"commit `{str(report.get('commit'))[:9]}`"]
    if cold:
        parts.append(f"startup readings {cold.get('startup_n')}/{cold.get('runs')}, timings {cold.get('delta_n')}/{cold.get('runs')}")
    for name in ("health", "presign"):
        if name in warm and "analytics_requests" in warm[name]:
            parts.append(f"{name} analytics {warm[name]['analytics_requests']}/{warm[name]['requests_sent']} requests")
    return ", ".join(parts)


def render_side(report):
    return render_table(report, None)


def render_table(before, after):
    single = after is None
    head = "| Metric | Value |\n| --- | ---: |" if single else \
        "| Metric | Before | After | Change | Change % |\n| --- | ---: | ---: | ---: | ---: |"
    lines = ["### Drive storage Worker: wasm size, cold start and warm CPU", "", head]
    for label, path, kind in METRICS:
        old, new = dig(before, path), dig(after, path) if after is not None else None
        if single:
            lines.append(f"| {label} | {fmt(old, kind)} |")
        else:
            change, percent = delta(old, new, kind)
            lines.append(f"| {label} | {fmt(old, kind)} | {fmt(new, kind)} | {change} | {percent} |")
    lines += ["", "Cold start is measured over successive versions of one Worker on isolated workers.dev sites. "
              "Startup Time is what Cloudflare reports when each version is uploaded. The client-measured figure is the "
              "first request that reaches a new version minus the median of 10 warm requests and includes network noise. "
              "CPU comes from Cloudflare's GraphQL analytics, which expose the p50 and p99 only (no p95). "
              "The presign figure is one invocation of the storage Worker reached over a service binding from a "
              "fixture front Worker (pure SigV4 signing, no network call to S3)."]
    sides = [("before", before)] if single else [("before", before), ("after", after)]
    lines.append("")
    for name, report in sides:
        lines.append(f"- {name}: {details(report)}")
    for name, report in sides:
        for problem in (report or {}).get("problems", []):
            lines.append(f"- **{name} problem:** {problem}")
        if report and report.get("cleanup") == "FAILED":
            lines.append(f"- **{name}:** cleanup failed; the hourly sweep will collect the test sites")
    return "\n".join(lines)


def compare(args):
    def load(path):
        try:
            return json.loads(Path(path).read_text())
        except (OSError, ValueError):
            return None
    before, after = load(args.before), load(args.after)
    if before is None and after is None:
        raise SystemExit("neither report could be read")
    note(render_table(before or {}, after or {}))
    unread = [name for name, report in (("before", before), ("after", after)) if report is None]
    if unread:
        print(f"::error::no report for {', '.join(unread)}")
    return 1 if unread or any((r or {}).get("problems") for r in (before, after)) else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for command in ("hosted", "local"):
        p = sub.add_parser(command)
        p.add_argument("--build-dir", required=True, help="workers/api/build holding index.js and index_bg.wasm")
        p.add_argument("--key", default="drivewasmsizelocal" if command == "local" else None, required=command == "hosted")
        p.add_argument("--label", default="run")
        p.add_argument("--commit", default="0" * 40 if command == "local" else None, required=command == "hosted")
        p.add_argument("--run-id", default=os.environ.get("WASM_SIZE_RUN_ID", "local"))
        p.add_argument("--runs", type=int, default=3 if command == "local" else 30)
        p.add_argument("--baseline-requests", type=int, default=30 if command == "local" else 300)
        p.add_argument("--presign-requests", type=int, default=3 if command == "local" else 100)
        p.add_argument("--presigns", type=int, default=20)
        p.add_argument("--analytics-wait", type=int, default=720, help="seconds to wait for analytics to settle")
        p.add_argument("--out", default=f"wasm-size-{command}.json")
    c = sub.add_parser("compare")
    c.add_argument("before")
    c.add_argument("after")
    k = sub.add_parser("cleanup")
    k.add_argument("--run-id", required=True)
    k.add_argument("keys", nargs="+")
    args = parser.parse_args(argv)
    return {"hosted": hosted, "local": local, "compare": compare, "cleanup": cleanup}[args.command](args)


if __name__ == "__main__":
    raise SystemExit(main())
