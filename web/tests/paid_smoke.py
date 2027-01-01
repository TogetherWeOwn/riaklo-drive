"""Run the synthetic paid journey across an isolated Core and Drive site."""

import argparse
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
import re
import secrets
import sys
from tempfile import TemporaryDirectory
import tomllib
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from smoke import browser


WEB = Path(__file__).resolve().parents[1]
ROOT = WEB.parent
API = ROOT / "workers/api"
MOCK = WEB / "tests/mock-s3"
# Match the existing mock S3 multipart fixture, which verifies both parts.
PARTS = (b"a" * (5 * 1024 * 1024), b"b" * 31)
PAYLOAD = b"".join(PARTS)
NAME = "paid-smoke.txt"


def config(path):
    return tomllib.loads(path.read_text())


def deploy_drive(site, core, sha):
    mock = config(MOCK / "wrangler.toml")
    mock["main"] = str(MOCK / mock["main"])
    mock["vars"] = {"MOCK_LANE": site.lane}
    access_id = secrets.token_hex(16)
    storage_secret = secrets.token_hex(32)
    site.deploy("s3", mock, {"MOCK_ACCESS_ID": access_id, "MOCK_SECRET_KEY": storage_secret})

    api_base = config(API / "wrangler.toml")
    api = api_base["env"]["transfers"]
    api.pop("tail_consumers")
    api.update(main=str(API / api_base["main"]), compatibility_date=api_base["compatibility_date"])
    api["vars"].update(GIT_SHA=sha, KOFRA_S3_PREFIX=f"lanes/{site.lane}",
                       KOFRA_BUCKET="drive-fixtures", KOFRA_REGION="test", KOFRA_ENDPOINT=site.origin("s3"))
    site.deploy("api", api, {"KOFRA_ACCESS_KEY_ID": access_id, "KOFRA_SECRET_ACCESS_KEY": storage_secret},
                wasm=True, public=False)

    web_base = config(WEB / "wrangler.toml")
    web = web_base["env"]["lifecycle"]
    for key in ("tail_consumers", "analytics_engine_datasets", "triggers"):
        web.pop(key)
    web.update(main=str(WEB / web_base["main"]), compatibility_date=web_base["compatibility_date"],
               observability=web_base["observability"])
    web["assets"]["directory"] = str(WEB / web["assets"]["directory"])
    db = web["d1_databases"][0]
    db["migrations_dir"] = str(WEB / db["migrations_dir"])
    site.database("drivedb", db)
    web["services"] = [{"binding": "DRIVE_STORAGE", "service": site.name("api")},
                       {"binding": "CORE_BILLING", "service": site.name("core")}]
    origin = site.origin("web")
    web["vars"].update(GIT_SHA=sha, PREVIEW_HOST=origin.removeprefix("https://"), CF_WEB_ANALYTICS_TOKEN=site.beacon,
                       BETA_LIMITS_ENABLED="true", BETA_INVITE_CAP="1", BETA_MAX_FILE_BYTES=str(len(PAYLOAD)),
                       DRIVE_PAID_PILOT_ENABLED="true", CORE_BILLING_ORIGIN=core.origin)
    preview_key = secrets.token_hex(16)
    site.deploy("web", web, {"PREVIEW_KEY": preview_key, "PREVIEW_SECOND_KEY": secrets.token_hex(16),
                            "CORE_BILLING_FIRST_TOKEN": core.tokens[0], "CORE_BILLING_SECOND_TOKEN": core.tokens[1],
                            "DRIVE_EXPORT_KEY": secrets.token_urlsafe(32)}, migrate="DRIVE_LIBRARY")
    site.health("web", sha)
    return origin, preview_key


def require(condition, label, headers):
    if not condition:
        raise RuntimeError(f"{label}, request ID {headers['x-request-id']}")


class Drive:
    def __init__(self, origin, preview_key):
        _, self.request, self.form = browser(origin)
        self.origin = origin
        self.file_id = str(uuid4())
        self.form("/?/signIn", 303, previewKey=preview_key)

    def upload(self, operation, status=200, **fields):
        body = json.dumps(dict(operation=operation, **fields)).encode()
        raw, headers = self.request("/api/upload", status, method="POST", body=body)
        try:
            return json.loads(raw), headers
        except ValueError:
            raise RuntimeError(f"Invalid Drive upload response, request ID {headers['x-request-id']}") from None

    def checkout(self):
        page, headers = self.request("/", html=True)
        require(b"No active Drive plan" in page and b"Upload file" not in page, "Unpaid member opened Drive", headers)
        self.form("/?/enroll", 403)
        self.request("/api/export", 401)
        _, headers = self.form("/?/upgrade", 303)
        print(f"Drive blocked unpaid access and opened Checkout ({headers['x-request-id']})", flush=True)
        return headers.get("location", ""), headers["x-request-id"]

    def write_fixture(self):
        self.form("/?/enroll", 303)
        page, headers = self.request("/", html=True)
        require(b"<p>Drive plan</p>" in page and b"Upload file" in page, "Paid member could not open Drive", headers)
        self.upload("start", id=self.file_id, name=NAME, size=len(PAYLOAD), parent=None)
        for number, payload in enumerate(PARTS, start=1):
            self.request(f"/api/upload/{self.file_id}/{number}", method="PUT", body=payload,
                         content="application/octet-stream")
        result, headers = self.upload("complete", id=self.file_id)
        require(result.get("size") == len(PAYLOAD), "Drive did not retain the paid upload", headers)
        print(f"Paid workspace opened and retained a synthetic upload ({headers['x-request-id']})", flush=True)

    def verify_after_cancellation(self):
        page, headers = self.request("/", html=True)
        require(b"No active Drive plan" in page and b"Upload file" not in page,
                "Canceled plan still offered uploads", headers)
        problem, headers = self.upload("start", 503, id=str(uuid4()), name="blocked.txt", size=1, parent=None)
        require(problem.get("problem") == "readOnly" and problem.get("requestId") == headers["x-request-id"],
                "Canceled plan did not return a read-only error with its request ID", headers)
        print(f"Drive refused a write after cancellation ({headers['x-request-id']})", flush=True)
        raw, headers = self.request("/api/export")
        try:
            manifest = json.loads(raw)
        except ValueError:
            raise RuntimeError(f"Invalid Drive export manifest, request ID {headers['x-request-id']}") from None
        entries = manifest.get("entries", [])
        require(manifest.get("origin") == self.origin and manifest.get("next") is None and len(entries) == 1,
                "Drive export manifest did not contain exactly the synthetic file", headers)
        entry = entries[0]
        download = urlsplit(entry.get("download") or "")
        require(entry.get("id") == self.file_id and entry.get("name") == NAME and entry.get("size") == len(PAYLOAD)
                and download.path == "/api/export/download" and parse_qs(download.query).get("id") == [self.file_id]
                and not (download.scheme or download.netloc),
                "Drive export entry did not match the retained file", headers)
        self.request(entry["download"], measure=(hashlib.sha256(PAYLOAD).digest(), len(PAYLOAD)))
        print(f"Drive export after cancellation matched the uploaded bytes ({headers['x-request-id']})", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("core_checkout", type=Path)
    parser.add_argument("lane", help="Fresh lowercase row slug starting with drivepaidsmoke")
    args = parser.parse_args()
    if not re.fullmatch(r"drivepaidsmoke[a-z0-9]{1,18}", args.lane):
        parser.error("Expected a fresh lowercase lane starting with drivepaidsmoke (maximum 32 characters)")
    sys.path.insert(0, str(args.core_checkout.resolve() / "scripts"))
    from paid_smoke import API as CORE_API, Core, Site, Stripe, revision, run_build

    core_sha, drive_sha = revision(args.core_checkout.resolve()), revision(ROOT)
    print(f"Testing Core {core_sha} and Drive {drive_sha} on lane {args.lane}", flush=True)
    for api in (CORE_API, API):
        run_build(api, "worker-build", "--release", ".", "--locked")
    run_build(WEB, "npm", "run", "build")
    with TemporaryDirectory(prefix="paid-smoke-") as temp, ExitStack() as cleanup:
        site = Site(Path(temp), args.lane, cleanup)
        stripe = Stripe(cleanup)
        core = Core(site, stripe, core_sha)
        origin, key = deploy_drive(site, core, drive_sha)
        core.verify_bad_webhook()
        core.expect_entitlement("unpaid")
        drive = Drive(origin, key)
        checkout, request_id = drive.checkout()
        stripe.pay(checkout, core.origin, core.email, request_id)
        core.expect_entitlement("paid")
        subscription = stripe.receipt(core.cents, core.email)
        drive.write_fixture()
        stripe.cancel(subscription)
        core.expect_entitlement("canceled")
        drive.verify_after_cancellation()
    print("Paid smoke passed and the isolated site was deleted.", flush=True)


if __name__ == "__main__":
    main()
