import contextlib
import datetime as dt
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import urllib.error

import test_site_sweep as sweep
import wasm_cold_start as W

SCRIPTS = Path(__file__).resolve().parents[1]
WRANGLER_TOML = SCRIPTS.parents[1] / "workers/api/wrangler.toml"

# Wrangler 4.171 output of a deploy, with the ANSI colour codes a terminal adds.
DEPLOY_OUTPUT = """
 \x1b[1m\x1b[33m⛅️ wrangler 4.171.0\x1b[0m
────────────────────
Attaching additional modules:
┌──────────────────┬───────────────┬────────────┐
│ Name             │ Type          │ Size       │
├──────────────────┼───────────────┼────────────┤
│ index_bg.wasm    │ compiled-wasm │ 806.61 KiB │
└──────────────────┴───────────────┴────────────┘
Total Upload: 831.07 KiB / gzip: 297.90 KiB
Worker Startup Time: 17 ms
Your Worker has access to the following bindings:
Binding                                                        Resource
env.GIT_SHA ("abcdef012345-07")                                Environment Variable
env.KOFRA_ACCESS_KEY_ID ("(hidden)")                           Environment Variable

Uploaded ts-riaklo-drivewasmsizebefore-api (3.41 sec)
Deployed ts-riaklo-drivewasmsizebefore-api triggers (1.12 sec)
  https://ts-riaklo-drivewasmsizebefore-api.example.workers.dev
Current Version ID: 1B2C3D4E-0000-4A5B-8C6D-123456789ABC
"""


def health(sha):
    return json.dumps({"ok": True, "app": "Fixture", "sha": sha}).encode()


class Statistics(unittest.TestCase):
    def test_percentile_interpolates_between_ranks(self):
        values = list(range(1, 31))
        self.assertEqual(W.percentile(values, 50), 15.5)
        self.assertAlmostEqual(W.percentile(values, 95), 28.55)
        self.assertEqual(W.percentile([5, 1, 3], 50), 3)
        self.assertEqual(W.percentile([4], 99), 4)
        self.assertEqual(W.percentile([1, 2], 0), 1)
        self.assertEqual(W.percentile([1, 2], 100), 2)
        self.assertIsNone(W.percentile([], 50))

    def test_gzip_size_is_deterministic_and_reports_raw_size(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "x.wasm"
            path.write_bytes(b"\0asm" + b"abc" * 1000)
            first, second = W.measure_wasm(path), W.measure_wasm(path)
        self.assertEqual(first, second)
        self.assertEqual(first["raw_bytes"], 3004)
        self.assertLess(first["gzip9_bytes"], 200)


class Parsing(unittest.TestCase):
    def test_reads_startup_time_and_version_from_real_output(self):
        self.assertEqual(W.parse_startup_ms(DEPLOY_OUTPUT), 17.0)
        self.assertEqual(W.parse_version_id(DEPLOY_OUTPUT), "1b2c3d4e-0000-4a5b-8c6d-123456789abc")

    def test_accepts_fractions_ansi_and_takes_the_last_reading(self):
        text = "Worker Startup Time: 3 ms\n\x1b[1mWorker Startup Time:\x1b[0m 12.5 ms\n"
        self.assertEqual(W.parse_startup_ms(text), 12.5)

    def test_missing_startup_time_is_unknown_not_zero(self):
        # Wrangler prints the line only when the API returned a non-zero startup time.
        without = DEPLOY_OUTPUT.replace("Worker Startup Time: 17 ms\n", "")
        self.assertIsNone(W.parse_startup_ms(without))
        self.assertIsNone(W.parse_startup_ms(""))
        self.assertIsNone(W.parse_startup_ms("Worker Startup Time: soon"))
        self.assertIsNone(W.parse_version_id(without.replace("Current Version ID", "Version")))

    def test_health_sha(self):
        self.assertEqual(W.health_sha(health("a-01")), "a-01")
        for bad in (b"", b"not json", b"[]", b"null"):
            self.assertIsNone(W.health_sha(bad))


class Config(unittest.TestCase):
    def setUp(self):
        self.base = W.read_base(WRANGLER_TOML)
        self.api = W.api_config(self.base, key="drivewasmsizebefore", main="/x/index.js", sha="abc", run_id="42")

    def test_api_config_is_the_transfers_shape_on_workers_dev_only(self):
        transfers = self.base["env"]["transfers"]
        api = self.api
        self.assertEqual(api["name"], "ts-riaklo-drivewasmsizebefore-api")
        self.assertIs(api["workers_dev"], True)
        self.assertIs(api["preview_urls"], False)
        self.assertEqual(api["routes"], [])
        self.assertNotIn("route", api)
        self.assertNotIn("custom_domain", json.dumps(api))
        self.assertNotIn("tail_consumers", api)
        self.assertEqual(api["observability"], transfers["observability"])
        self.assertIs(api["observability"]["enabled"], True)
        self.assertIs(api["observability"]["logs"]["enabled"], True)
        self.assertIs(api["observability"]["traces"]["enabled"], True)
        self.assertIs(api["observability"]["redact_query_string"], True)
        self.assertEqual(api["compatibility_date"], self.base["compatibility_date"])
        self.assertEqual(api["compatibility_flags"], transfers["compatibility_flags"])
        self.assertEqual(api["vars"]["APP_NAME"], transfers["vars"]["APP_NAME"])
        self.assertEqual(api["vars"]["GIT_SHA"], "abc")
        self.assertEqual(api["vars"]["KOFRA_TENANT_ENABLED"], "true")
        self.assertEqual(api["vars"]["KOFRA_ENDPOINT"], "https://s3.invalid")
        self.assertEqual(api["vars"]["KOFRA_S3_PREFIX"], "lanes/drivewasmsizebefore")
        self.assertEqual(api["vars"][W.MARKER], "42")
        self.assertIs(api["find_additional_modules"], True)
        self.assertNotIn("d1_databases", api)

    def test_front_config_binds_the_api_and_keeps_the_same_rules(self):
        front = W.front_config(self.api, main="/x/front.mjs")
        self.assertEqual(front["name"], "ts-riaklo-drivewasmsizebefore-front")
        self.assertIs(front["workers_dev"], True)
        self.assertEqual(front["routes"], [])
        self.assertEqual(front["services"], [{"binding": "API", "service": self.api["name"]}])
        self.assertEqual(front["observability"], self.api["observability"])
        self.assertEqual(front["vars"], {W.MARKER: "42"})

    def test_source_has_no_hardcoded_product_name(self):
        text = (SCRIPTS / "wasm_cold_start.py").read_text()
        self.assertNotIn(self.base["env"]["transfers"]["vars"]["APP_NAME"], text)

    def test_unsafe_configs_are_refused(self):
        for change in (
            {"workers_dev": False}, {"preview_urls": True}, {"routes": [{"pattern": "x.example.test/*"}]},
            {"route": "x.example.test/*"}, {"name": "riaklo-drive"}, {"name": "ts-riaklo-other-api"},
            {"routes": [{"pattern": "x.example.test", "custom_domain": True}]},
            {"observability": {**self.api["observability"], "enabled": False}},
            {"observability": {**self.api["observability"], "redact_query_string": False}},
            {"observability": {**self.api["observability"], "traces": {"enabled": False}}},
        ):
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                W.check_config({**self.api, **change}, "api")

    def test_keys_must_start_with_drive_so_the_sweep_collects_them(self):
        self.assertTrue(W.KEY.fullmatch("drivewasmsizebefore"))
        for bad in ("wasmsizebefore", "Drivewasm", "drive-wasm", "drive", "drive" + "a" * 28):
            self.assertFalse(W.KEY.fullmatch(bad), bad)

    def test_secrets_are_synthetic_and_valid_for_the_s3_client(self):
        secrets = W.synthetic_secrets()
        self.assertTrue(secrets["KOFRA_ACCESS_KEY_ID"].startswith("synthetic"))
        self.assertNotIn("/", secrets["KOFRA_ACCESS_KEY_ID"] + ",")
        self.assertNotEqual(secrets, W.synthetic_secrets())

    def test_stage_copies_only_the_shipped_files(self):
        with tempfile.TemporaryDirectory() as directory:
            build = Path(directory) / "build"
            (build / "worker").mkdir(parents=True)
            for name in ("index.js", "index_bg.wasm", "package.json", "worker/shim.mjs"):
                (build / name).write_bytes(b"x")
            (Path(directory) / "stage").mkdir()
            main, front = W.stage(build, Path(directory) / "stage")
            self.assertEqual(sorted(p.name for p in main.parent.iterdir()), ["index.js", "index_bg.wasm"])
            self.assertEqual(front.name, "front.mjs")
            self.assertIn("storage.internal", front.read_text())

    def test_stage_refuses_an_unbuilt_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "build").mkdir()
            (Path(directory) / "stage").mkdir()
            with self.assertRaises(RuntimeError):
                W.stage(Path(directory) / "build", Path(directory) / "stage")


class ColdStart(unittest.TestCase):
    def fake_get(self, script):
        """script: list of (status, body, ms) answers, then the last one repeats."""
        calls = []

        def get(url, timeout=20):
            calls.append(url)
            return script[min(len(calls) - 1, len(script) - 1)]
        get.calls = calls
        return get

    def test_old_version_answers_are_not_cold_and_delta_is_clamped(self):
        old = (200, health("old"), 30.0)
        get = self.fake_get([old, old, (200, health("new"), 90.0)] + [(200, health("new"), 20.0)] * 10)
        sleeps = []
        result = W.cold_cycle("u", "new", warm_n=10, wait_s=60, get=get, sleep=sleeps.append)
        self.assertEqual(result["cold_ms"], 90.0)
        self.assertEqual(result["warm_median_ms"], 20.0)
        self.assertEqual(result["delta_ms"], 70.0)
        self.assertEqual(len(get.calls), 13)
        self.assertEqual(sleeps, [0.5, 0.5])
        slow_warm = self.fake_get([(200, health("new"), 5.0)] + [(200, health("new"), 20.0)] * 10)
        self.assertEqual(W.cold_cycle("u", "new", warm_n=10, wait_s=60, get=slow_warm, sleep=lambda s: None)["delta_ms"], 0.0)

    def test_gives_up_when_the_new_version_never_serves(self):
        ticks = iter(range(0, 1000, 10))
        result = W.cold_cycle("u", "new", warm_n=3, wait_s=25, get=self.fake_get([(200, health("old"), 1.0)]),
                              sleep=lambda s: None, clock=lambda: next(ticks))
        self.assertIn("not served within 25 s", result["error"])
        failed = W.cold_cycle("u", "new", warm_n=3, wait_s=25, get=self.fake_get([(530, b"", 1.0)]),
                              sleep=lambda s: None, clock=lambda: next(ticks))
        self.assertIn("HTTP 530", failed["error"])

    def test_a_bad_warm_request_fails_the_sample(self):
        get = self.fake_get([(200, health("new"), 50.0), (200, health("new"), 5.0), (500, b"", 5.0)])
        self.assertIn("error", W.cold_cycle("u", "new", warm_n=3, wait_s=5, get=get, sleep=lambda s: None))

    def test_thirty_runs_aggregate_to_p50_and_p95(self):
        shas = {}

        def deploy(i):
            shas["current"] = f"v{i}"
            return f"v{i}", float(i + 1), f"00000000-0000-0000-0000-{i:012d}"

        def get(url, timeout=20):
            # The first request after each deploy takes (i + 1) * 10 ms more than a warm one.
            sha = shas["current"]
            first = sha not in shas.setdefault("seen", set())
            shas["seen"].add(sha)
            return 200, health(sha), (100.0 + (int(sha[1:]) + 1) * 10 if first else 100.0)

        cold = W.run_cold(30, deploy, "u", warm_n=10, wait_s=5, get=get, sleep=lambda s: None, log=lambda m: None)
        self.assertEqual(cold["problems"], [])
        self.assertEqual((cold["startup_n"], cold["delta_n"]), (30, 30))
        self.assertEqual(cold["startup_p50_ms"], 15.5)
        self.assertAlmostEqual(cold["startup_p95_ms"], 28.55)
        self.assertEqual(cold["delta_p50_ms"], 155.0)
        self.assertAlmostEqual(cold["delta_p95_ms"], 285.5)

    def test_unreadable_startup_time_fails_closed_and_is_reported(self):
        def deploy(i):
            return f"v{i}", None, None

        def get(url, timeout=20):
            return 200, health(f"v{get.index}"), 10.0

        get.index = 0
        cold = W.run_cold(1, lambda i: ("v0", None, None), "u", warm_n=2, wait_s=5, get=lambda u, t=20: (200, health("v0"), 10.0),
                          sleep=lambda s: None, log=lambda m: None)
        self.assertEqual(cold["startup_n"], 0)
        self.assertIsNone(cold["startup_p50_ms"])
        self.assertTrue(any("no Worker Startup Time" in p for p in cold["problems"]))
        self.assertTrue(any("0 of 1 Worker Startup Time" in p for p in cold["problems"]))

    def test_repeated_version_ids_mean_a_deploy_made_no_new_version(self):
        cold = W.summarize_cold([{"startup_ms": 1.0, "delta_ms": 0.0}] * 2, [], ["same", "same"], 2)
        self.assertTrue(any("same version id" in p for p in cold["problems"]))


class Analytics(unittest.TestCase):
    def test_reads_requests_and_quantiles(self):
        body = {"data": {"viewer": {"accounts": [{"workersInvocationsAdaptive": [
            {"sum": {"requests": 1500, "subrequests": 0, "errors": 0}, "quantiles": {"cpuTimeP50": 1200, "cpuTimeP99": 4000}},
            {"sum": {"requests": 500, "subrequests": 0, "errors": 1}, "quantiles": {"cpuTimeP50": 900, "cpuTimeP99": 6000}},
        ]}]}}}
        seen = {}

        def post(method, url, token, payload):
            seen.update(method=method, url=url, token=token, payload=payload)
            return 200, body

        stats = W.invocation_stats("script", "s", "e", account="acct", token="tok", post=post)
        self.assertEqual(stats, {"requests": 2000, "errors": 1, "cpu_p50_us": 1200, "cpu_p99_us": 6000})
        self.assertEqual(seen["url"], W.CF + "/graphql")
        self.assertEqual(seen["payload"]["variables"], {"account": "acct", "script": "script", "start": "s", "end": "e"})
        self.assertEqual(W.cpu_ms(stats, "cpu_p50_us"), 1.2)

    def test_errors_and_empty_answers_are_unavailable_not_zero(self):
        for answer in ((200, {"data": None, "errors": [{"message": "denied"}]}), (403, {"raw": "no"}), (200, {})):
            stats = W.invocation_stats("s", "a", "b", account="x", token="t", post=lambda *a: answer)
            self.assertIn("unavailable", stats)

        def broken(*args):
            raise urllib.error.URLError("down")
        self.assertIn("unavailable", W.invocation_stats("s", "a", "b", account="x", token="t", post=broken))
        empty = {"data": {"viewer": {"accounts": [{"workersInvocationsAdaptive": []}]}}}
        stats = W.invocation_stats("s", "a", "b", account="x", token="t", post=lambda *a: (200, empty))
        self.assertEqual((stats["requests"], stats["cpu_p50_us"]), (0, None))

    def test_settle_waits_for_every_request_within_a_bound(self):
        readings = iter([{"unavailable": "x"}, {"requests": 10}, {"requests": 300}])
        sleeps = []
        stats = W.settle_stats(lambda: next(readings), 300, sleep=sleeps.append, clock=lambda: 0)
        self.assertEqual((stats["complete"], stats["requests"], len(sleeps)), (True, 300, 2))
        ticks = iter(range(0, 10000, 400))
        late = W.settle_stats(lambda: {"requests": 5}, 300, seconds=900, sleep=lambda s: None, clock=lambda: next(ticks))
        self.assertFalse(late["complete"])
        self.assertEqual(late["expected_requests"], 300)

    def test_warm_section_labels_missing_data(self):
        section = W.warm_section({"unavailable": "GraphQL HTTP 403"}, 300)
        self.assertEqual((section["cpu_p50_ms"], section["complete"], section["unavailable"]), (None, False, "GraphQL HTTP 403"))


class FakeCloud:
    """A Cloudflare account that remembers which scripts exist."""
    token, account = "tok", "acct"

    def __init__(self, existing=(), markers=None, stubborn=()):
        self.scripts = set(existing)
        self.markers = markers or {}
        self.stubborn = set(stubborn)
        self.log = []

    def subdomain(self):
        return "example"

    def settings(self, name):
        if name in self.scripts:
            bindings = [{"name": W.MARKER, "text": self.markers[name], "type": "plain_text"}] if name in self.markers else []
            return 200, {"result": {"bindings": bindings}}
        return 404, {}

    def delete(self, name):
        self.log.append(("delete", name))
        if name not in self.stubborn:
            self.scripts.discard(name)


class Cleanup(unittest.TestCase):
    def test_existing_or_unreadable_names_are_refused(self):
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            W.ensure_absent(FakeCloud(existing={"b"}), ["a", "b"])
        cloud = FakeCloud()
        cloud.settings = lambda name: (500, {})
        with self.assertRaisesRegex(RuntimeError, "HTTP 500"):
            W.ensure_absent(cloud, ["a"])
        W.ensure_absent(FakeCloud(), ["a", "b"])

    def test_cloud_treats_a_network_failure_as_no_answer(self):
        def down(*args):
            raise urllib.error.URLError("down")
        cloud = W.Cloud("t", "a", send=down)
        self.assertEqual(cloud.settings("x")[0], 0)
        with self.assertRaises(RuntimeError):
            W.ensure_absent(cloud, ["x"])
        with self.assertRaises(RuntimeError):
            cloud.subdomain()

    def test_delete_and_verify_removes_front_before_api_and_checks_workers_dev(self):
        cloud = FakeCloud(existing={"f", "a"})
        urls = []

        def get(url, timeout=20):
            urls.append(url)
            return 404, b"", 1.0
        W.delete_and_verify(cloud, ["f", "a"], "example", get=get, sleep=lambda s: None)
        self.assertEqual(cloud.log, [("delete", "f"), ("delete", "a")])
        self.assertEqual(urls, ["https://f.example.workers.dev/", "https://a.example.workers.dev/"])
        self.assertEqual(cloud.scripts, set())

    def test_a_site_that_survives_deletion_is_an_error(self):
        cloud = FakeCloud(existing={"f", "a"}, stubborn={"a"})
        with self.assertRaisesRegex(RuntimeError, "a settings still answer HTTP 200"):
            W.delete_and_verify(cloud, ["f", "a"], "example", get=lambda u, t=20: (404, b"", 1.0), sleep=lambda s: None, tries=2)
        self.assertEqual(cloud.log, [("delete", "f"), ("delete", "a")])  # f was still deleted
        with self.assertRaisesRegex(RuntimeError, "workers.dev still answers HTTP 200"):
            W.delete_and_verify(FakeCloud(), ["a"], "example", get=lambda u, t=20: (200, b"", 1.0), sleep=lambda s: None)

    def test_cleanup_command_only_touches_sites_marked_with_its_run(self):
        names = {"ts-riaklo-drivewasmsizebefore-api": "7", "ts-riaklo-drivewasmsizebefore-front": "7",
                 "ts-riaklo-drivewasmsizeafter-api": "other", "ts-riaklo-drivewasmsizeafter-front": None}
        markers = {name: run for name, run in names.items() if run}
        cloud = FakeCloud(existing=set(names), markers=markers)
        args = mock.Mock(run_id="7", keys=["drivewasmsizebefore", "drivewasmsizeafter"])

        def gone(request, timeout=20):
            raise urllib.error.HTTPError(request.full_url, 404, "gone", {}, io.BytesIO(b""))
        env = {"CLOUDFLARE_API_TOKEN": "t", "CLOUDFLARE_ACCOUNT_ID": "a"}
        with mock.patch.dict(W.os.environ, env), mock.patch.object(W, "Cloud", lambda *a: cloud), \
                mock.patch.object(W, "OPENER", mock.Mock(open=gone)), \
                mock.patch.object(W.time, "sleep", lambda s: None), contextlib.redirect_stdout(io.StringIO()) as out:
            code = W.cleanup(args)
        self.assertEqual(code, 0)
        self.assertEqual(cloud.scripts, {"ts-riaklo-drivewasmsizeafter-api", "ts-riaklo-drivewasmsizeafter-front"})
        self.assertIn("belongs to another run", out.getvalue())

    def test_owned_by_reads_the_marker_binding(self):
        settings = {"result": {"bindings": [{"name": "GIT_SHA", "text": "x"}, {"name": W.MARKER, "text": "9"}]}}
        self.assertTrue(W.owned_by(settings, "9"))
        self.assertFalse(W.owned_by(settings, "10"))
        self.assertFalse(W.owned_by({}, "9"))
        self.assertFalse(W.owned_by({"result": None}, "9"))

    def test_the_hourly_sweep_collects_these_names(self):
        now = dt.datetime(2026, 12, 6, 12, tzinfo=dt.timezone.utc)
        old = (now - dt.timedelta(hours=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
        recent = (now - dt.timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")

        class Listing:
            a, t = "acct", "tok"
            http = None

            def __init__(self, stamp):
                self.stamp, self.deleted = stamp, []

            def get_all(self, path, key=None):
                if path == "workers/scripts":
                    return [{"id": f"ts-riaklo-{key}-{role}", "created_on": self.stamp, "modified_on": self.stamp}
                            for key in ("drivewasmsizebefore", "drivewasmsizeafter") for role in W.ROLES] + \
                           [{"id": "ts-riaklo-corepr1-api", "created_on": self.stamp, "modified_on": self.stamp}]
                return []

            def delete(self, path):
                self.deleted.append(path)
                return True, 200, {}

        for stamp, expected in ((old, 4), (recent, 0)):
            listing = Listing(stamp)
            with contextlib.redirect_stdout(io.StringIO()):
                sweep.main(["--project", "riaklo", "--key-prefix", "drive", "--apply"], cf=listing, now=now,
                           pr_lookup=lambda n: None)
            self.assertEqual(len(listing.deleted), expected)
            self.assertTrue(all("corepr1" not in path for path in listing.deleted))


class Rendering(unittest.TestCase):
    def report(self, label, gzip9, startup, cpu, **extra):
        data = {
            "mode": "hosted", "label": label, "commit": "a" * 40, "problems": [], "cleanup": "deleted",
            "size": {"raw_bytes": gzip9 * 3, "gzip9_bytes": gzip9},
            "cold": {"runs": 30, "startup_n": 30, "delta_n": 29, "startup_p50_ms": startup, "startup_p95_ms": startup and startup * 2,
                     "delta_p50_ms": 40.0, "delta_p95_ms": 120.0},
            "warm": {"health": {"requests_sent": 300, "analytics_requests": 300, "cpu_p50_ms": 0.4, "cpu_p99_ms": 1.5},
                     "presign": {"requests_sent": 2000, "analytics_requests": 2000, "cpu_p50_ms": cpu, "cpu_p99_ms": cpu * 4}},
        }
        data.update(extra)
        return data

    def test_compare_renders_deltas(self):
        text = W.render_table(self.report("before", 291271, 20.0, 1.2), self.report("after", 244946, 14.0, 1.0))
        self.assertIn("| Metric | Before | After | Change | Change % |", text)
        self.assertIn("| Wasm size, gzip -9 (bytes) | 291,271 | 244,946 | -46,325 | -15.9% |", text)
        self.assertIn("| Worker Startup Time p50 (ms, platform-reported) | 20.0 | 14.0 | -6.0 | -30.0% |", text)
        self.assertIn("| Warm CPU per SigV4 presign p50 (ms, Cloudflare analytics) | 1.200 | 1.000 | -0.200 | -16.7% |", text)
        self.assertIn("p50 and p99 only (no p95)", text)
        self.assertIn("startup readings 30/30, timings 29/30", text)
        self.assertIn("presign analytics 2000/2000 requests", text)

    def test_missing_values_and_problems_are_shown_honestly(self):
        after = self.report("after", 100, None, 1.0, problems=["only 0 of 30 Worker Startup Time readings are available"],
                            cleanup="FAILED")
        after["cold"]["startup_p50_ms"] = after["cold"]["startup_p95_ms"] = None
        text = W.render_table(self.report("before", 100, 20.0, 1.0), after)
        self.assertIn("| Worker Startup Time p50 (ms, platform-reported) | 20.0 | n/a | n/a | n/a |", text)
        self.assertIn("**after problem:** only 0 of 30", text)
        self.assertIn("cleanup failed", text)
        self.assertNotIn("before problem", text)

    def test_single_side_and_missing_side(self):
        self.assertIn("| Metric | Value |", W.render_side(self.report("before", 100, 20.0, 1.0)))
        text = W.render_table(self.report("before", 100, 20.0, 1.0), {})
        self.assertIn("- after: not measured", text)
        self.assertIn("| Wasm size, raw (bytes) | 300 | n/a | n/a | n/a |", text)

    def test_zero_baseline_has_no_percentage(self):
        self.assertEqual(W.delta(0, 5, "ms"), ("+5.0", "n/a"))

    def test_compare_command_writes_the_summary_and_flags_problems(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            (directory / "before.json").write_text(json.dumps(self.report("before", 100, 20.0, 1.0)))
            (directory / "after.json").write_text(json.dumps(self.report("after", 90, 18.0, 0.9)))
            summary = directory / "summary.md"
            with mock.patch.dict(W.os.environ, {"GITHUB_STEP_SUMMARY": str(summary)}), contextlib.redirect_stdout(io.StringIO()):
                code = W.main(["compare", str(directory / "before.json"), str(directory / "after.json")])
                missing = W.main(["compare", str(directory / "before.json"), str(directory / "none.json")])
            self.assertEqual(code, 0)
            self.assertEqual(missing, 1)
            self.assertIn("| Wasm size, gzip -9 (bytes) | 100 | 90 | -10 | -10.0% |", summary.read_text())


class Hosted(unittest.TestCase):
    """The whole hosted path against a simulated Cloudflare account, with no network."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        (root / "workers/api/build").mkdir(parents=True)
        (root / "workers/api/wrangler.toml").write_text(WRANGLER_TOML.read_text())
        (root / "workers/api/build/index.js").write_text("export default {}")
        (root / "workers/api/build/index_bg.wasm").write_bytes(b"\0asm" + bytes(range(256)) * 40)
        self.root = root
        self.cloud = FakeCloud()
        self.current = {}
        self.deployed = []
        self.stats_calls = []

    def tearDown(self):
        self.tmp.cleanup()

    def deploy(self, config, secrets, *, cwd, **kwargs):
        config = json.loads(Path(config).read_text())
        self.assertTrue(Path(secrets).exists())
        name = config["name"]
        self.assertIs(config["workers_dev"], True)
        self.assertEqual(config["routes"], [])
        self.cloud.scripts.add(name)
        self.cloud.markers[name] = config["vars"][W.MARKER]
        self.deployed.append(name)
        if name.endswith("-api"):
            self.current["sha"] = config["vars"]["GIT_SHA"]
            count = sum(1 for n in self.deployed if n.endswith("-api"))
            return f"Worker Startup Time: {10 + count} ms\nCurrent Version ID: {count:08d}-0000-0000-0000-000000000000\n"
        return "Deployed front\n"

    def opener(self, request, timeout=20):
        url = request.full_url
        host = url.split("/")[2]
        name = host.split(".")[0]
        path = "/" + url.split("/", 3)[3] if url.count("/") > 2 else "/"
        if name not in self.cloud.scripts:
            raise urllib.error.HTTPError(url, 404, "nothing here", {}, io.BytesIO(b"gone"))
        if name.endswith("-api") and path == "/health":
            body = health(self.current["sha"])
        elif name.endswith("-front") and path.startswith("/presign"):
            body = b'{"requested":20,"ok":20}'
        elif name.endswith("-front"):
            body = b"ok"
        else:
            raise urllib.error.HTTPError(url, 404, "not found", {}, io.BytesIO(b"no"))
        response = mock.MagicMock()
        response.status = 200
        response.read.return_value = body
        response.__enter__.return_value = response
        return response

    def run_hosted(self, **overrides):
        args = W.argparse.Namespace(
            build_dir=str(self.root / "workers/api/build"), key="drivewasmsizebefore", label="before",
            commit="a" * 40, run_id="77", runs=4, baseline_requests=6, presign_requests=3, presigns=20,
            analytics_wait=60, out=str(self.root / "out.json"), command="hosted")
        for key, value in overrides.items():
            setattr(args, key, value)

        def stats(script, start, end, **kwargs):
            self.stats_calls.append((script, start, end))
            sent = 6 if script.endswith("-api") and len(self.stats_calls) == 1 else 60
            return {"requests": sent if "api" in script else 3, "errors": 0, "cpu_p50_us": 1500, "cpu_p99_us": 5000}

        env = {"CLOUDFLARE_API_TOKEN": "tok", "CLOUDFLARE_ACCOUNT_ID": "acct"}
        wrangler = self.root / "wrangler"
        wrangler.write_text("")
        with mock.patch.dict(W.os.environ, env), mock.patch.object(W, "WRANGLER", wrangler), \
                mock.patch.object(W, "Cloud", lambda *a: self.cloud), mock.patch.object(W, "wrangler_deploy", self.deploy), \
                mock.patch.object(W, "wrangler_version", lambda: "4.171.0"), mock.patch.object(W, "OPENER", mock.Mock(open=self.opener)), \
                mock.patch.object(W, "invocation_stats", stats), mock.patch.object(W.time, "sleep", lambda s: None), \
                mock.patch.object(W.signal, "signal"), contextlib.redirect_stdout(io.StringIO()):
            code = W.hosted(args)
        return code, json.loads(Path(args.out).read_text())

    def test_full_run_measures_then_deletes_both_sites(self):
        code, report = self.run_hosted()
        self.assertEqual(report["problems"], [])
        self.assertEqual(code, 0)
        self.assertEqual(self.deployed.count("ts-riaklo-drivewasmsizebefore-api"), 5)  # warm-up plus 4 versions
        self.assertEqual(self.deployed[-1], "ts-riaklo-drivewasmsizebefore-front")
        self.assertEqual(self.cloud.scripts, set())
        self.assertEqual([entry[1] for entry in self.cloud.log],
                         ["ts-riaklo-drivewasmsizebefore-front", "ts-riaklo-drivewasmsizebefore-api"])
        self.assertEqual(report["cold"]["startup_n"], 4)
        self.assertEqual(report["cold"]["startup_p50_ms"], 13.5)
        self.assertEqual(report["size"]["raw_bytes"], 4 + 256 * 40)
        self.assertEqual(report["warm"]["health"]["cpu_p50_ms"], 1.5)
        self.assertEqual(report["warm"]["presign"]["cpu_p99_ms"], 5.0)
        self.assertEqual(report["warm"]["presign"]["requests_sent"], 60)
        self.assertIn("verified HTTP 404", report["cleanup"])
        self.assertEqual(report["wrangler"], "4.171.0")
        self.assertEqual(self.stats_calls[0][0], "ts-riaklo-drivewasmsizebefore-api")

    def test_existing_site_is_refused_and_left_alone(self):
        self.cloud.scripts.add("ts-riaklo-drivewasmsizebefore-front")
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            self.run_hosted()
        self.assertEqual(self.cloud.log, [])
        self.assertEqual(self.deployed, [])

    def test_failure_midway_still_deletes_everything_and_reports(self):
        calls = {"n": 0}
        original = self.deploy

        def flaky(config, secrets, **kwargs):
            calls["n"] += 1
            if calls["n"] == 3:
                self.cloud.scripts.add("ts-riaklo-drivewasmsizebefore-api")
                raise RuntimeError("wrangler deploy failed: boom")
            return original(config, secrets, **kwargs)
        self.deploy = flaky
        code, report = self.run_hosted()
        self.assertEqual(code, 1)
        self.assertEqual(self.cloud.scripts, set())
        self.assertTrue(any("boom" in problem for problem in report["problems"]))
        self.assertNotIn("cold", report)  # cold results are only kept when the whole loop finished
        self.assertIn("verified HTTP 404", report["cleanup"])

    def test_failed_cleanup_fails_the_run_and_is_reported(self):
        def broken(*args, **kwargs):
            raise RuntimeError("Test site cleanup failed: x")
        with mock.patch.object(W, "delete_and_verify", broken):
            code, report = self.run_hosted()
        self.assertEqual(code, 1)
        self.assertEqual(report["cleanup"], "FAILED")
        self.assertTrue(any("cleanup failed" in problem for problem in report["problems"]))

    def test_incomplete_analytics_is_a_problem_and_leaves_cpu_blank(self):
        def never(fetch, expected, **kwargs):
            return {"unavailable": "GraphQL HTTP 403", "expected_requests": expected, "complete": False}
        with mock.patch.object(W, "settle_stats", never):
            code, report = self.run_hosted()
        self.assertEqual(code, 1)
        self.assertTrue(any("analytics for health" in problem for problem in report["problems"]))
        self.assertIsNone(report["warm"]["health"]["cpu_p50_ms"])
        self.assertEqual(report["warm"]["health"]["unavailable"], "GraphQL HTTP 403")
        self.assertEqual(self.cloud.scripts, set())


class Deploy(unittest.TestCase):
    def test_retries_once_and_hides_the_token(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command)
            return mock.Mock(returncode=1, stdout="", stderr="auth failed for secret-token\n")
        with mock.patch.dict(W.os.environ, {"CLOUDFLARE_API_TOKEN": "secret-token"}):
            with self.assertRaises(RuntimeError) as caught:
                W.wrangler_deploy("c.json", "s.json", cwd=".", runner=runner, sleep=lambda s: None)
        self.assertEqual(len(calls), 2)
        self.assertNotIn("secret-token", str(caught.exception))
        self.assertEqual(calls[0][1:4], ["deploy", "--no-bundle", "--config"])
        self.assertIn("--secrets-file", calls[0])

    def test_returns_combined_output_on_success(self):
        runner = lambda command, **kwargs: mock.Mock(returncode=0, stdout="a\n", stderr="b\n")
        self.assertEqual(W.wrangler_deploy("c", "s", cwd=".", runner=runner), "a\n\nb\n")


if __name__ == "__main__":
    unittest.main()
