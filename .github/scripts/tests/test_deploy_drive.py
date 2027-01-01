import contextlib, io, json, tempfile, tomllib, unittest, uuid
from pathlib import Path
from unittest import mock

import deploy_drive as D

REPO = D.ROOT
SHA = "a" * 40
DATABASE_ID = str(uuid.UUID(int=72))


class FakeTarget:
    """Stands in for Cloudflare and Wrangler, and records what each receives."""
    def __init__(self, root):
        self.calls, self.deployed, self.root = [], {}, root

    def http(self, method, url, token, body=None):
        self.calls.append((method, url))
        if url.endswith("/workers/subdomain"):
            result = {"subdomain": "synthetic"}
        elif url.endswith("/settings"):
            if Path(url).parent.name not in self.deployed:
                return 404, {}
            result = {"observability": {"enabled": True, "logs": {"enabled": True}, "traces": {"enabled": True}}}
        elif "/d1/database" in url:
            result = [] if method == "GET" else {"uuid": DATABASE_ID}
        else:
            raise AssertionError(f"Unexpected Cloudflare call: {method} {url}")
        return 200, {"success": True, "result": result}

    def wrangler(self, args, **kwargs):
        self.calls.append(args[1:3])
        config = json.loads(Path(args[args.index("--config") + 1]).read_text())
        if args[1] == "deploy":
            self.deployed[config["name"]] = config

    def prepare(self, changes):
        for relative in D.WORKERS.values():
            (self.root / relative).mkdir(parents=True)
            text = (REPO / relative / "wrangler.toml").read_text()
            for path, old, new in changes:
                if path == relative:
                    before, marker, production = text.partition("[env.production]")
                    if old not in production:
                        raise AssertionError(f"{old} is not in the production settings")
                    text = before + marker + production.replace(old, new)
            (self.root / relative / "wrangler.toml").write_text(text)
        bundle = self.root / "bundle"
        for role, entry in D.ENTRIES.items():
            (bundle / role).mkdir(parents=True)
            (bundle / role / entry).touch()
        (bundle / "migrations").mkdir()
        (bundle / "migrations/0001.sql").touch()
        return bundle

    def deploy_preview(self, changes=()):
        bundle = self.prepare(changes)
        request_id = str(uuid.UUID(int=1))
        page = {"X-Request-ID": request_id}, f"request ID {request_id}".encode()
        with (mock.patch.dict("os.environ", CLOUDFLARE_ACCOUNT_ID="synthetic", CLOUDFLARE_API_TOKEN="synthetic"),
              mock.patch.multiple(D, ROOT=self.root, http=self.http, smoke=mock.DEFAULT,
                                  smoke_request=lambda *_: page),
              mock.patch.object(D.subprocess, "run", self.wrangler),
              contextlib.redirect_stdout(io.StringIO())):
            D.stage(D.configs(bundle, SHA), SHA, "drivepr72", "0" * 32, keep=True)
        return self.deployed["ts-riaklo-drivepr72-web"], self.deployed["ts-riaklo-drivepr72-api"]


class PreviewIsolation(unittest.TestCase):
    def preview(self, *changes):
        with tempfile.TemporaryDirectory() as directory:
            self.target = FakeTarget(Path(directory))
            return self.target.deploy_preview(changes)

    def test_preview_uses_its_own_resources(self):
        web, api = self.preview()
        production = tomllib.loads((REPO / "web/wrangler.toml").read_text())["env"]
        limits = {limit["name"]: limit for limit in web["ratelimits"]}
        self.assertEqual(set(limits), {"SIGNIN_RATE_LIMIT", "SUPPORT_RATE_LIMIT"})
        self.assertEqual(limits["SIGNIN_RATE_LIMIT"]["simple"], {"limit": 20, "period": 60})
        self.assertEqual(limits["SUPPORT_RATE_LIMIT"]["simple"], {"limit": 10, "period": 60})
        others = {limit["namespace_id"] for settings in production.values() for limit in settings["ratelimits"]}
        self.assertFalse(others & {limit["namespace_id"] for limit in limits.values()})
        self.assertEqual([(d["binding"], d["database_name"], d["database_id"]) for d in web["d1_databases"]],
                         [("DRIVE_LIBRARY", "ts-riaklo-drivepr72-db", DATABASE_ID)])
        self.assertEqual(web["services"], [{"binding": "DRIVE_STORAGE", "service": api["name"]}])
        self.assertEqual({b["name"] for b in web["durable_objects"]["bindings"]}, {"DRIVE_UPLOADS", "DRIVE_CORE_SESSIONS"})
        for worker in (web, api):
            self.assertFalse(worker.keys() & {"analytics_engine_datasets", "tail_consumers", "triggers"})
            self.assertEqual((worker["routes"], worker["vars"]["GIT_SHA"]), ([], SHA))

    def test_preview_keeps_flags_off_when_production_turns_them_on(self):
        on = '"false"', '"true"'
        web, api = self.preview(("web", *on), ("workers/api", *on))
        self.assertNotIn("true", [*web["vars"].values(), *api["vars"].values()])
        self.assertEqual(web["vars"]["DRIVE_CORE_SSO_ENABLED"], "false")
        self.assertEqual(api["vars"]["KOFRA_TENANT_ENABLED"], "false")

    def test_preview_stops_before_the_first_call_when_a_setting_is_unsafe_or_missing(self):
        web, api = "web", "workers/api"
        service = '[[env.production.services]]\nbinding = "DRIVE_STORAGE"\nservice = "riaklo-drive"\n'
        uploads = '[[env.production.durable_objects.bindings]]\nname = "DRIVE_UPLOADS"\nclass_name = "TransferUpload"\n'
        sessions = '[[env.production.durable_objects.bindings]]\nname = "DRIVE_CORE_SESSIONS"\nclass_name = "CoreSession"\n'
        signin = 'name = "SIGNIN_RATE_LIMIT"\nnamespace_id = "21201"\n'
        support = 'name = "SUPPORT_RATE_LIMIT"\nnamespace_id = "21202"\n'
        signin_rate, support_rate = "simple = { limit = 20, period = 60 }\n", "simple = { limit = 10, period = 60 }\n"
        block = "[[env.production.ratelimits]]\n"
        variables = "[env.production.vars]\n"
        cases = {
            "second database": (web, service, '[[env.production.d1_databases]]\nbinding = "SUPPORT_DB"\ndatabase_name = "live"\n' + service, "SUPPORT_DB"),
            "database fallback": (web, 'migrations_dir = "migrations"\n', 'migrations_dir = "migrations"\npreview_database_id = "live"\n', "DRIVE_LIBRARY"),
            "second service": (web, service, service + '[[env.production.services]]\nbinding = "CORE_BILLING"\nservice = "live"\n', "CORE_BILLING"),
            "service entrypoint": (web, service, service + 'entrypoint = "Live"\n', "DRIVE_STORAGE"),
            "entrypoint without a service": (web, 'service = "riaklo-drive"\n', 'entrypoint = "Live"\n', "DRIVE_STORAGE"),
            "missing service": (web, service, "", "DRIVE_STORAGE is missing"),
            "missing uploads object": (web, uploads, "", "DRIVE_UPLOADS is missing"),
            "missing sessions object": (web, sessions, "", "DRIVE_CORE_SESSIONS is missing"),
            "object in another Worker": (web, sessions, sessions + 'script_name = "live"\n', "DRIVE_CORE_SESSIONS"),
            "object with another class": (web, uploads, uploads.replace("TransferUpload", "CoreSession"), "DRIVE_UPLOADS"),
            "object no migration creates": (web, 'new_sqlite_classes = ["CoreSession"]', "new_sqlite_classes = []", "DRIVE_CORE_SESSIONS"),
            "objects taken from another Worker": (web, 'tag = "v2"', 'tag = "v2"\ntransferred_classes = [{ from = "CoreSession", from_script = "live", to = "CoreSession" }]', "migrations"),
            "missing asset binding": (web, 'binding = "ASSETS"\nrun_worker_first = true\n', "run_worker_first = true\n", "ASSETS is missing"),
            "missing sign-in limiter": (web, block + signin + signin_rate, "", "SIGNIN_RATE_LIMIT is missing"),
            "missing support limiter": (web, block + support + support_rate, "", "SUPPORT_RATE_LIMIT is missing"),
            "new limiter": (web, block + signin, block + 'name = "SEARCH_RATE_LIMIT"\nnamespace_id = "1"\n' + signin_rate + block + signin, "SEARCH_RATE_LIMIT"),
            "sign-in limiter without a rate": (web, signin + signin_rate, signin, "SIGNIN_RATE_LIMIT needs"),
            "sign-in limiter without a limit": (web, signin + signin_rate, signin + "simple = { period = 60 }\n", "SIGNIN_RATE_LIMIT needs"),
            "sign-in limiter that allows nothing": (web, signin + signin_rate, signin + "simple = { limit = 0, period = 60 }\n", "SIGNIN_RATE_LIMIT needs"),
            "support limiter without a limit": (web, support + support_rate, support + "simple = { period = 60 }\n", "SUPPORT_RATE_LIMIT needs"),
            "support limiter without a period": (web, support + support_rate, support + "simple = { limit = 10 }\n", "SUPPORT_RATE_LIMIT needs"),
            "support limiter with another period": (web, support + support_rate, support + "simple = { limit = 10, period = 30 }\n", "SUPPORT_RATE_LIMIT needs"),
            "live address": (web, variables, variables + 'DRIVE_CORE_ISSUER = "https://live.invalid"\n', "DRIVE_CORE_ISSUER"),
            "missing revision": (web, 'GIT_SHA = "dev"\n', "", "GIT_SHA is missing"),
            "storage bucket": (api, variables, '[[env.production.r2_buckets]]\nbinding = "FILES"\nbucket_name = "live"\n' + variables, "r2_buckets"),
            "storage prefix": (api, variables, variables + 'KOFRA_S3_PREFIX = "live"\n', "KOFRA_S3_PREFIX"),
        }
        for worker in (web, api):
            for signal in ("logs", "traces"):
                cases[f"{worker} {signal} destination"] = (
                    worker, variables, f"[env.production.observability]\nenabled = true\n[env.production.observability.{signal}]\n"
                    f'enabled = true\ndestinations = ["live"]\n' + variables, f"observability.{signal}.destinations")
        for name, (*change, setting) in cases.items():
            with self.subTest(name):
                with self.assertRaisesRegex(RuntimeError, setting):
                    self.preview(change)
                self.assertEqual(self.target.calls, [])


class ProductionTarget(FakeTarget):
    def http(self, method, url, token, body=None):
        self.calls.append((method, url))
        if method != "GET" or not url.endswith(f"/d1/database/{DATABASE_ID}"):
            raise AssertionError(f"Unexpected Cloudflare call: {method} {url}")
        return 200, {"success": True, "result": {"name": "riaklo-drive-library"}}

    def deploy_production(self, changes=(), live="true", **workflow_env):
        bundle = self.prepare(changes)
        workflow = "synthetic/drive/.github/workflows/deploy-production.yml@refs/heads/main"
        env = {"CLOUDFLARE_ACCOUNT_ID": "synthetic", "CLOUDFLARE_API_TOKEN": "synthetic",
               "CF_WEB_ANALYTICS_TOKEN": "0" * 32, "DRIVE_PRODUCTION_D1_ID": DATABASE_ID,
               "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": SHA,
               "GITHUB_REPOSITORY": "synthetic/drive", "GITHUB_WORKFLOW_REF": workflow}
        if live is not None:
            env["DRIVE_CORE_PROD_LIVE"] = live
        env.update(workflow_env)
        with (mock.patch.dict("os.environ", env, clear=True),
              mock.patch.multiple(D, ROOT=self.root, http=self.http),
              mock.patch.object(D.subprocess, "check_output", return_value=SHA),
              mock.patch.object(D.subprocess, "run", self.wrangler),
              mock.patch("sys.argv", ["deploy_drive.py", "production", str(bundle)]),
              contextlib.redirect_stdout(io.StringIO())):
            D.main()


class ProductionActivation(unittest.TestCase):
    def production(self, *changes, live="true", **workflow_env):
        with tempfile.TemporaryDirectory() as directory:
            self.target = ProductionTarget(Path(directory))
            self.target.deploy_production(changes, live, **workflow_env)

    def test_production_deploys_with_every_flag_off(self):
        self.production()
        self.assertEqual(self.target.calls[1:], [["deploy", "--no-bundle"], ["deploy", "--no-bundle"],
                                                 ["d1", "migrations"], ["deploy", "--no-bundle"]])
        self.assertEqual(list(self.target.deployed), ["riaklo-drive-telemetry", "riaklo-drive", "riaklo-drive-web"])
        web = self.target.deployed["riaklo-drive-web"]
        self.assertEqual(web["vars"]["DRIVE_ABUSE_ENABLED"], "false")
        self.assertEqual(web["d1_databases"][0]["database_id"], DATABASE_ID)

    def test_production_stops_before_the_first_call_when_a_flag_is_on(self):
        cases = [("web", "DRIVE_ABUSE_ENABLED", value) for value in ('"true"', '"TRUE"', "true")]
        cases += [("web", "DRIVE_LIFECYCLE_ENABLED", '"true"'), ("web", "DRIVE_CORE_SSO_ENABLED", '"true"'),
                  ("workers/api", "KOFRA_TENANT_ENABLED", '"true"')]
        for worker, flag, value in cases:
            with self.subTest(f"{flag} = {value}"):
                with self.assertRaisesRegex(RuntimeError, "requires the live beta release"):
                    self.production((worker, f'{flag} = "false"', f"{flag} = {value}"))
                self.assertEqual(self.target.calls, [])

    def test_production_stops_before_the_first_call_unless_core_is_exactly_live(self):
        for live in (None, "", "false", "True", "TRUE", " true", "true\n", "1"):
            with self.subTest(live=live):
                with self.assertRaisesRegex(RuntimeError, "live core"):
                    self.production(live=live)
                self.assertEqual(self.target.calls, [])

    def test_production_stops_before_the_first_call_for_a_public_worker(self):
        exposures = (
            ("routes", "[]", '[{ pattern = "drive.example.test", custom_domain = true }]'),
            ("workers_dev", "false", "true"),
            ("preview_urls", "false", "true"),
        )
        for role, worker in D.WORKERS.items():
            for setting, dormant, public in exposures:
                with self.subTest(role=role, setting=setting):
                    with self.assertRaisesRegex(RuntimeError, rf"no public routes \({role}\)"):
                        self.production((worker, f"{setting} = {dormant}", f"{setting} = {public}"))
                    self.assertEqual(self.target.calls, [])

    def test_production_stops_before_the_first_call_for_another_workflow_or_revision(self):
        workflow = "synthetic/drive/.github/workflows/deploy-production.yml"
        branch = "refs/heads/synthetic"
        cases = {
            "another branch": {"GITHUB_REF": branch, "GITHUB_WORKFLOW_REF": f"{workflow}@{branch}"},
            "another revision": {"GITHUB_SHA": "b" * 40},
            "another workflow": {
                "GITHUB_WORKFLOW_REF": "synthetic/drive/.github/workflows/ci.yml@refs/heads/main",
            },
        }
        for name, workflow_env in cases.items():
            with self.subTest(name):
                with self.assertRaisesRegex(RuntimeError, "requires the deploy-production workflow and live core"):
                    self.production(**workflow_env)
                self.assertEqual(self.target.calls, [])
