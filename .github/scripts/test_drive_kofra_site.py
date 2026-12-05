"""Re-run the transfer acceptance gate on a disposable workers.dev site with real S3."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from uuid import uuid4

from test_drive_beta_site import (
    API, ROOT, WEB, cleanup, cloudflare, deploy, read_config, run, wait_for_revision, write_json,
)

LANE = "drivebetareplay"
S3_PREFIX = f"lanes/{LANE}/"
SITE = f"ts-riaklo-{LANE}"
OBJECT_KEY = re.compile(re.escape(S3_PREFIX) + r"[a-f0-9-]{36}")


class LaneStorage:
    def __init__(self):
        self.endpoint = os.environ["KOFRA_ENDPOINT"]
        self.region = os.environ["KOFRA_REGION"]
        self.bucket = os.environ["KOFRA_BUCKET"]
        self.secrets = {key: os.environ.pop(key) for key in ("KOFRA_ACCESS_KEY_ID", "KOFRA_SECRET_ACCESS_KEY")}
        endpoint = urlsplit(self.endpoint)
        if (endpoint.scheme != "https" or not endpoint.hostname or endpoint.username is not None
                or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment):
            raise ValueError("KOFRA_ENDPOINT must be an HTTPS origin")
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", self.bucket):
            raise ValueError("Invalid Kofra bucket")
        if not re.fullmatch(r"[a-z0-9-]+", self.region) or not all(self.secrets.values()):
            raise ValueError("Kofra region and credentials are required")

    def s3(self, operation, *args):
        env = {
            **os.environ,
            "AWS_ACCESS_KEY_ID": self.secrets["KOFRA_ACCESS_KEY_ID"],
            "AWS_SECRET_ACCESS_KEY": self.secrets["KOFRA_SECRET_ACCESS_KEY"],
            "AWS_SESSION_TOKEN": "",
            "AWS_CONFIG_FILE": os.devnull,
            "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
            "AWS_REQUEST_CHECKSUM_CALCULATION": "when_required",
            "AWS_RESPONSE_CHECKSUM_VALIDATION": "when_required",
        }
        result = subprocess.run(
            ["aws", "s3api", operation, "--endpoint-url", self.endpoint, "--region", self.region,
             "--bucket", self.bucket, "--output", "json", "--no-cli-pager", *args],
            env=env, capture_output=True, text=True, timeout=60, check=False,
        )
        if result.returncode:
            raise RuntimeError(f"S3 {operation} failed (exit {result.returncode})")
        return json.loads(result.stdout) if result.stdout.strip() else {}

    def inventory(self):
        objects = self.s3("list-objects-v2", "--prefix", S3_PREFIX).get("Contents", [])
        if any(not OBJECT_KEY.fullmatch(row["Key"]) for row in objects):
            raise RuntimeError("Unexpected key in the acceptance lane")
        return objects

    def clear(self):
        objects = self.inventory()
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda row: self.s3("delete-object", "--key", row["Key"]), objects))
        if self.inventory():
            raise RuntimeError("S3 acceptance lane was still populated after cleanup")
        print("Verified the S3 acceptance lane has no completed objects after cleanup.", flush=True)


def site_config(storage, db, hostname, revision):
    api_base = read_config(API)
    web_base = read_config(WEB)
    api, web = api_base["env"]["transfers"], web_base["env"]["transfers"]
    for config in (api, web):
        config.pop("tail_consumers", None)
        config.pop("analytics_engine_datasets", None)
        config.update(routes=[], preview_urls=False)

    api.update(name=f"{SITE}-api", main=str(API / api_base["main"]), workers_dev=False,
               compatibility_date=api_base["compatibility_date"])
    api["vars"].update(
        GIT_SHA=revision, KOFRA_S3_PREFIX=S3_PREFIX.rstrip("/"), KOFRA_ENDPOINT=storage.endpoint,
        KOFRA_BUCKET=storage.bucket, KOFRA_REGION=storage.region,
    )
    web.update(name=f"{SITE}-web", main=str(WEB / web_base["main"]), workers_dev=True,
               compatibility_date=web_base["compatibility_date"], observability=web_base["observability"])
    web["assets"]["directory"] = str(WEB / web["assets"]["directory"])
    web["d1_databases"][0].update(database_name=db["name"], database_id=db["uuid"],
                                 migrations_dir=str(WEB / "migrations"))
    web["services"][0]["service"] = api["name"]
    web["vars"].update(GIT_SHA=revision, PREVIEW_HOST=hostname)
    return api, web


def replay(temp, storage, revision, subdomain, beacon, resources):
    hostname = f"{SITE}-web.{subdomain}.workers.dev"
    url = f"https://{hostname}"
    for role in ("web", "api"):
        cloudflare("GET", f"workers/scripts/{SITE}-{role}/settings", status=404)
    db = cloudflare("POST", "d1/database", {"name": f"{SITE}-db"})
    db_path = f"d1/database/{db['uuid']}"
    resources.append((db_path, db_path))
    if storage.inventory():
        raise RuntimeError("The dedicated S3 acceptance lane must be empty before a run")

    try:
        api, web = site_config(storage, db, hostname, revision)
        keys = {key: uuid4().hex for key in ("PREVIEW_KEY", "PREVIEW_SECOND_KEY")}

        def deploy_worker(role, config, secrets):
            path = f"workers/scripts/{config['name']}"
            resources.append((f"{path}?force=true", f"{path}/settings"))
            deploy(temp, role, config, secrets)

        deploy_worker("api", api, storage.secrets)
        config = write_json(temp / "database.json", web)
        run("npx", "--no-install", "wrangler", "d1", "migrations", "apply", "DRIVE_LIBRARY", "--remote",
            "--config", config)
        deploy_worker("web", web, {**keys, "CF_WEB_ANALYTICS_TOKEN": beacon})
        wait_for_revision(url, revision)
        result = subprocess.run(
            ["node", "tests/transfer_acceptance.mjs"], cwd=WEB, stdout=subprocess.PIPE, text=True,
            env={**os.environ, **keys, "TRANSFER_TEST_URL": url, "TRANSFER_TEST_SHA": revision}, check=False,
        )
        if not result.stdout.strip():
            raise RuntimeError("Hosted workload failed before producing a transfer report")
        report = json.loads(result.stdout)
        objects = storage.inventory()
        if len(objects) != report["verified_pairs"] or sum(row["Size"] for row in objects) != report["verified_bytes"]:
            raise RuntimeError("Hosted object inventory did not match the verified transfers")
        query = """
            SELECT count(*) AS files, count(pending_size) AS pending, coalesce(sum(pending_size), 0) AS reserved,
              sum(size) AS bytes, (SELECT sum(bytes) FROM drive_usage) AS metered FROM drive_entries
        """
        rows = cloudflare("POST", f"{db_path}/query", {"sql": query})[0]["results"]
        if rows != [{
            "files": report["verified_pairs"], "pending": 0, "reserved": 0,
            "bytes": report["verified_bytes"], "metered": report["verified_bytes"],
        }]:
            raise RuntimeError("Hosted D1 reservations or usage did not reconcile")
        print(json.dumps({**report, "revision": revision, "reserved_bytes": 0}, indent=2), flush=True)
        result.check_returncode()
    finally:
        storage.clear()


def main():
    storage = LaneStorage()
    subdomain, beacon = os.environ["WORKERS_DEV_SUBDOMAIN"], os.environ["CF_WEB_ANALYTICS_TOKEN"]
    if not re.fullmatch(r"[a-z0-9-]+", subdomain) or not re.fullmatch(r"[a-fA-F0-9]{32}", beacon):
        raise ValueError("A workers.dev subdomain and Web Analytics token are required")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip():
        raise RuntimeError("Use a clean checkout of the revision to verify")

    build_env = {key: value for key, value in os.environ.items() if not key.startswith(("CLOUDFLARE_", "CF_"))}
    run("npm", "run", "build", env=build_env)
    subprocess.run(["worker-build", "--release", "--", "--locked"], cwd=API, env=build_env, check=True)

    resources = []
    try:
        with TemporaryDirectory(prefix="drive-kofra-acceptance-") as directory:
            replay(Path(directory), storage, revision, subdomain, beacon, resources)
    finally:
        cleanup(resources)


if __name__ == "__main__":
    main()
