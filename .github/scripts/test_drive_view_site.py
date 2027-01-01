"""Deploy the built PR head to a throwaway workers.dev site and prove in-browser viewing with synthetic files.

By default the HTTP smoke runs against a storage double that serves filler bytes. With
VIEW_PROOF_BROWSER=1 the double keeps the small synthetic fixtures byte for byte, and Playwright opens
each one in real Chromium and Firefox (screenshots and a JSON summary go to VIEW_PROOF_DIR).
"""
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import uuid

from test_drive_beta_site import (
    API, FIXTURES, MOCK, WEB, cleanup, cloudflare, deploy, read_config, run, wait_for_revision, write_json,
)


def prove(temp, resources):
    lane, beacon = os.environ["TEST_SITE_KEY"], os.environ["CF_WEB_ANALYTICS_TOKEN"]
    subdomain, revision = os.environ["WORKERS_DEV_SUBDOMAIN"], os.environ["TEST_HEAD_SHA"]
    if not re.fullmatch(r"driveview[a-z0-9]{1,28}", lane):
        raise ValueError("The test site key must start with driveview")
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
    # The baseline profile keeps part sizes, never bytes. The browser proof's stored profile keeps only
    # its own small synthetic fixtures.
    browser_proof = os.environ.get("VIEW_PROOF_BROWSER") == "1"
    mock["vars"] = {"MOCK_LANE": lane, "FIXTURE_PROFILE": "stored" if browser_proof else "baseline"}
    access = uuid.uuid4().hex

    api_base = read_config(API)
    api = api_base["env"]["transfers"]
    api.pop("tail_consumers", None)
    api.update(**shared, name=f"{prefix}-api", main=str(API / api_base["main"]), workers_dev=False,
               compatibility_date=api_base["compatibility_date"])
    api["vars"].update(
        GIT_SHA=revision,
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
    web["vars"].update(GIT_SHA=revision, PREVIEW_HOST=hostname, CF_WEB_ANALYTICS_TOKEN=beacon)
    keys = {"PREVIEW_KEY": uuid.uuid4().hex, "PREVIEW_SECOND_KEY": uuid.uuid4().hex}

    def deploy_worker(role, config, secrets):
        worker = f"workers/scripts/{config['name']}"
        resources.append((f"{worker}?force=true", f"{worker}/settings"))
        deploy(temp, role, config, secrets)

    storage_secret = uuid.uuid4().hex
    deploy_worker("s3", mock, {"MOCK_ACCESS_ID": access, "MOCK_SECRET_KEY": storage_secret})
    deploy_worker("api", api, {"KOFRA_ACCESS_KEY_ID": access, "KOFRA_SECRET_ACCESS_KEY": storage_secret})
    run("npx", "--no-install", "wrangler", "d1", "migrations", "apply", "DRIVE_LIBRARY", "--remote",
        "--config", write_json(temp / "database.json", web))
    deploy_worker("web", web, keys)
    wait_for_revision(url, revision)
    env = {**os.environ, **keys, "TRANSFER_TEST_URL": url, "TRANSFER_TEST_SHA": revision}
    if browser_proof:
        out = os.environ.get("VIEW_PROOF_DIR") or str(WEB / ".svelte-kit/view-proof")
        run("node", "tests/view_browser.mjs", "--browsers", os.environ.get("VIEW_BROWSERS", "chromium,firefox"),
            "--out", out, env=env)
    else:
        run("python3", "tests/view_smoke.py", env=env)
    print(f"Verified {revision} on {url}", flush=True)


if __name__ == "__main__":
    resources = []
    try:
        with TemporaryDirectory(prefix="drive-view-") as directory:
            prove(Path(directory), resources)
    finally:
        cleanup(resources)
