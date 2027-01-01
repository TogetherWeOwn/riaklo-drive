"""Deploy the built PR head to a throwaway workers.dev site and exercise beta limits."""
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import time
import tomllib
from urllib.error import URLError
from urllib.request import Request, urlopen
import uuid

from test_site_sweep import CF, http


ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / "web"
API = ROOT / "workers/api"
MOCK = WEB / "tests/mock-s3"
FIXTURES = WEB / "tests/fixtures"


def read_config(directory):
    return tomllib.loads((directory / "wrangler.toml").read_text())


def run(*args, env=None):
    subprocess.run(args, cwd=WEB, env=env, check=True)


def write_json(path, value):
    path.write_text(json.dumps(value))
    return str(path)


def deploy(temp, role, config, secrets=None):
    args = ["npx", "--no-install", "wrangler", "deploy", "--config",
            write_json(temp / f"{role}.json", config)]
    if secrets:
        args += ["--secrets-file", write_json(temp / f"{role}.secrets.json", secrets)]
    run(*args)


def cloudflare(method, path, body=None, *, status=None):
    account, token = os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["CLOUDFLARE_API_TOKEN"]
    code, response = http(method, f"{CF}/accounts/{account}/{path}", token, body)
    if status is not None:
        if code != status:
            raise RuntimeError(f"Cloudflare {method} {path.split('/')[0]} returned {code}, expected {status}")
        return None
    expected = (200, 204, 404) if method == "DELETE" else (200, 201)
    if code not in expected or (method != "DELETE" and not response.get("success")):
        codes = [item.get("code") for item in response.get("errors", [])]
        raise RuntimeError(f"Cloudflare {method} {path.split('/')[0]} returned {code} ({codes})")
    return response.get("result")


def wait_for_revision(url, revision):
    request = Request(f"{url}/health", headers={"User-Agent": "DrivePreviewSmoke/1.0"})
    for _ in range(20):
        try:
            with urlopen(request, timeout=5) as response:
                if json.load(response)["revision"] == revision:
                    return
        except (URLError, TimeoutError):
            pass
        time.sleep(3)
    raise RuntimeError("The test site did not serve the expected revision")


def prove(temp, resources):
    lane, beacon = os.environ["TEST_SITE_KEY"], os.environ["CF_WEB_ANALYTICS_TOKEN"]
    subdomain, revision = os.environ["WORKERS_DEV_SUBDOMAIN"], os.environ["TEST_HEAD_SHA"]
    if not re.fullmatch(r"drivebetalimit[a-z0-9]{1,28}", lane):
        raise ValueError("The test site key must start with drivebetalimit")
    if not re.fullmatch(r"[a-z0-9-]+", subdomain) or not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("The test site needs a workers.dev subdomain and a full commit SHA")
    if not re.fullmatch(r"[a-fA-F0-9]{32}", beacon):
        raise ValueError("The test site needs its Cloudflare Web Analytics beacon token")
    prefix = f"ts-riaklo-{lane}"
    hostname = f"{prefix}-web.{subdomain}.workers.dev"
    url = f"https://{hostname}"

    for role in ("web", "api", "s3"):
        cloudflare("GET", f"workers/scripts/{prefix}-{role}/settings", status=404)
    database = cloudflare("POST", "d1/database", {"name": f"{prefix}-db"})
    resources.append((f"d1/database/{database['uuid']}", f"d1/database/{database['uuid']}"))

    shared = {"routes": [], "preview_urls": False}
    mock = read_config(MOCK)
    mock.update(**shared, name=f"{prefix}-s3", main=str(MOCK / mock["main"]), workers_dev=True)
    mock["vars"] = {"MOCK_BETA_FAILURES": "true", "MOCK_LANE": lane}
    access = uuid.uuid4().hex

    api_base = read_config(API)
    api = api_base["env"]["transfers"]
    api.pop("tail_consumers", None)
    api.update(**shared, name=f"{prefix}-api", main=str(API / api_base["main"]), workers_dev=False,
               compatibility_date=api_base["compatibility_date"])
    api["vars"].update(
        GIT_SHA=revision, BETA_LIMITS_ENABLED="true",
        BETA_BILLING_CATALOG=(FIXTURES / "beta-catalog.json").read_text(),
        KOFRA_S3_PREFIX=f"lanes/{lane}", KOFRA_BUCKET="drive-fixtures", KOFRA_REGION="test",
        KOFRA_ENDPOINT=f"https://{prefix}-s3.{subdomain}.workers.dev",
    )
    web_base = read_config(WEB)
    web = web_base["env"]["transfers"]
    # Keep test events out of the long-lived transfer lane's analytics.
    web.pop("tail_consumers", None)
    web.pop("analytics_engine_datasets", None)
    web.update(**shared, name=f"{prefix}-web", main=str(WEB / web_base["main"]), workers_dev=True,
               compatibility_date=web_base["compatibility_date"], observability=web_base["observability"])
    web["assets"]["directory"] = str(WEB / web["assets"]["directory"])
    web["d1_databases"][0].update(database_name=database["name"], database_id=database["uuid"],
                                 migrations_dir=str(WEB / "migrations"))
    web["services"][0]["service"] = api["name"]
    web["vars"].update(
        GIT_SHA=revision, PREVIEW_HOST=hostname, CF_WEB_ANALYTICS_TOKEN=beacon,
        BETA_LIMITS_ENABLED="true", BETA_INVITE_CAP="1", BETA_MAX_FILE_BYTES="250000000",
    )
    keys = {"PREVIEW_KEY": uuid.uuid4().hex, "PREVIEW_SECOND_KEY": uuid.uuid4().hex}

    def deploy_worker(role, config, secrets):
        worker = f"workers/scripts/{config['name']}"
        resources.append((f"{worker}?force=true", f"{worker}/settings"))
        deploy(temp, role, config, secrets)

    storage_secret = uuid.uuid4().hex
    deploy_worker("s3", mock, {"MOCK_ACCESS_ID": access, "MOCK_SECRET_KEY": storage_secret})
    deploy_worker("api", api, {"KOFRA_ACCESS_KEY_ID": access, "KOFRA_SECRET_ACCESS_KEY": storage_secret})
    web_config = write_json(temp / "database.json", web)
    run("npx", "--no-install", "wrangler", "d1", "migrations", "apply", "DRIVE_LIBRARY", "--remote",
        "--config", web_config)
    run("npx", "--no-install", "wrangler", "d1", "execute", "DRIVE_LIBRARY", "--remote",
        "--file", str(FIXTURES / "beta-usage.sql"), "--config", web_config)
    deploy_worker("web", web, keys)
    wait_for_revision(url, revision)
    run("python3", "tests/beta_smoke.py", env={
        **os.environ, **keys, "TRANSFER_TEST_URL": url, "TRANSFER_TEST_SHA": revision,
    })
    print(f"Verified {revision} on {url}", flush=True)


def cleanup(resources):
    failed = []
    for path, read_back in reversed(resources):
        try:
            cloudflare("DELETE", path)
            if read_back:
                cloudflare("GET", read_back, status=404)
        except (RuntimeError, OSError) as error:
            failed.append(str(error))
    if failed:
        raise RuntimeError(f"Test site cleanup failed: {', '.join(failed)}")
    if resources:
        print("Deleted the test Workers and D1 database and verified their absence.", flush=True)


if __name__ == "__main__":
    resources = []
    try:
        with TemporaryDirectory(prefix="drive-beta-") as directory:
            prove(Path(directory), resources)
    finally:
        cleanup(resources)
