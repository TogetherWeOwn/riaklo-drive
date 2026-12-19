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

    def deploy_preview(self, changes=()):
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

    def test_preview_stops_before_the_first_call_when_a_binding_has_no_isolated_value(self):
        web, api = "web", "workers/api"
        cases = {
            "second database": (web, "[[env.production.services]]", '[[env.production.d1_databases]]\nbinding = "SUPPORT_DB"\ndatabase_name = "live"\n[[env.production.services]]'),
            "second service": (web, "[[env.production.services]]", '[[env.production.services]]\nbinding = "CORE_BILLING"\nservice = "live"\n[[env.production.services]]'),
            "named service entrypoint": (web, 'service = "riaklo-drive"\n', 'service = "riaklo-drive"\nentrypoint = "Live"\n'),
            "object in another Worker": (web, 'class_name = "CoreSession"', 'class_name = "CoreSession"\nscript_name = "live"'),
            "objects taken from another Worker": (web, 'tag = "v2"', 'tag = "v2"\ntransferred_classes = [{ from = "CoreSession", from_script = "live", to = "CoreSession" }]'),
            "missing limiter": (web, 'name = "SIGNIN_RATE_LIMIT"', 'name = "RENAMED_RATE_LIMIT"'),
            "new limiter": (web, 'name = "SUPPORT_RATE_LIMIT"', 'name = "SEARCH_RATE_LIMIT"'),
            "live address": (web, 'APP_NAME = "Riaklo Drive"', 'APP_NAME = "Riaklo Drive"\nDRIVE_CORE_ISSUER = "https://live.invalid"'),
            "missing revision": (web, 'GIT_SHA = "dev"\n', ""),
            "storage bucket": (api, "[env.production.vars]", '[[env.production.r2_buckets]]\nbinding = "FILES"\nbucket_name = "live"\n[env.production.vars]'),
            "storage prefix": (api, 'KOFRA_TENANT_ENABLED = "false"', 'KOFRA_TENANT_ENABLED = "true"\nKOFRA_S3_PREFIX = "live"'),
        }
        for name, change in cases.items():
            with self.subTest(name):
                with self.assertRaises(RuntimeError):
                    self.preview(change)
                self.assertEqual(self.target.calls, [])
