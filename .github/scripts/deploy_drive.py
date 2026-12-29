"""Deploy the CI artifact to an isolated Drive site or production."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import secrets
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
WORKERS = {"web": "web", "api": "workers/api", "tail": "workers/telemetry"}
ENTRIES = {"web": "worker.js", "api": "index.js", "tail": "worker.js"}
BEACON = b"https://static.cloudflareinsights.com/beacon.min.js"
# Every Worker in the account that names a rate-limit namespace shares its counters.
PREVIEW_RATE_LIMITS = {"SIGNIN_RATE_LIMIT": "21209", "SUPPORT_RATE_LIMIT": "21210"}
PREVIEW_OBJECTS = {"DRIVE_UPLOADS": "TransferUpload", "DRIVE_CORE_SESSIONS": "CoreSession"}
# Each web binding type: the field that names a binding, all its fields, and the bindings a preview needs.
PREVIEW_BINDINGS = {
    "d1_databases": ("binding", {"binding", "database_name", "database_id", "migrations_dir"}, {"DRIVE_LIBRARY"}),
    "services": ("binding", {"binding", "service"}, {"DRIVE_STORAGE"}),
    "durable_objects": ("name", {"name", "class_name"}, set(PREVIEW_OBJECTS)),
    "ratelimits": ("name", {"name", "namespace_id", "simple"}, set(PREVIEW_RATE_LIMITS)),
}
PREVIEW_SETTINGS = {"name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls",
                    "routes", "observability", "rules", "find_additional_modules", "vars"}
PREVIEW_WEB_SETTINGS = PREVIEW_SETTINGS | {"assets", "migrations"} | PREVIEW_BINDINGS.keys()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def cf(method, path, body=None, *, statuses=(200,)):
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    status, envelope = http(method, f"{CF}/accounts/{account}/{path}", os.environ["CLOUDFLARE_API_TOKEN"], body)
    if status not in statuses or (status not in (204, 404) and envelope.get("success") is not True):
        raise RuntimeError(f"Cloudflare {method} {path} returned HTTP {status}")
    return status, envelope.get("result")


def configs(bundle, sha):
    result = {}
    for role, relative in WORKERS.items():
        config = tomllib.loads((ROOT / relative / "wrangler.toml").read_text())
        settings = config.pop("env")["production"]
        config.pop("build", None)
        config.update(settings)
        if config["routes"] or config["workers_dev"] or config["preview_urls"]:
            raise RuntimeError(f"The dormant release must have no public routes ({role})")
        config["main"] = str(bundle / role / ENTRIES[role])
        config["find_additional_modules"] = True
        if not Path(config["main"]).is_file():
            raise RuntimeError(f"The CI bundle is missing the {role} Worker")
        if "GIT_SHA" in config["vars"]:
            config["vars"]["GIT_SHA"] = sha
        result[role] = config
    web = result["web"]
    web["assets"]["directory"] = str(bundle / "assets")
    database = web["d1_databases"][0]
    migrations = bundle / "migrations"
    if not list(migrations.glob("*.sql")):
        raise RuntimeError("The CI bundle is missing the D1 migrations")
    database["migrations_dir"] = str(migrations)
    return result


def deploy(config, *, dry_run=False, rum_token=None):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "wrangler.json"
        path.write_text(json.dumps(config))
        options = ["--config", str(path)]
        if dry_run:
            options.append("--dry-run")
        elif "d1_databases" in config:
            binding = config["d1_databases"][0]["binding"]
            subprocess.run([WRANGLER, "d1", "migrations", "apply", binding, "--remote", *options],
                           cwd=ROOT, check=True)
        if rum_token:
            secrets = path.with_name("secrets.json")
            secrets.write_text(json.dumps({"CF_WEB_ANALYTICS_TOKEN": rum_token}))
            options.extend(["--secrets-file", str(secrets)])
        subprocess.run([WRANGLER, "deploy", "--no-bundle", *options], cwd=ROOT, check=True)


def smoke_request(origin, path, expected_status):
    request = urllib.request.Request(origin + path, headers={"Accept": "text/html", "User-Agent": "Drive-Release/1.0"})
    opener = urllib.request.build_opener(NoRedirect())
    for attempt in range(12):
        try:
            response = opener.open(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            body = response.read()
            if (response.status == expected_status and response.headers.get("X-Request-ID")
                    and response.headers.get("cf-mitigated") is None):
                return response.headers, body
        if attempt < 11:
            time.sleep(5)
    raise RuntimeError(f"{path} did not return HTTP {expected_status} with a request ID")


def smoke(origin, sha, rum_token):
    _, body = smoke_request(origin, "/health", 200)
    health = json.loads(body)
    if health.get("status") != "ok" or health.get("revision") != sha:
        raise RuntimeError("Web health did not report the candidate SHA")
    pages = (
        ("/", 200), ("/support", 200), ("/support/contact", 200), ("/support/export", 200),
        ("/support/report", 200), ("/data", 401), ("/release-proof-missing", 404),
    )
    for path, status in pages:
        headers, body = smoke_request(origin, path, status)
        if headers.get("X-App-Revision") != sha or not headers.get("Content-Type", "").startswith("text/html"):
            raise RuntimeError(f"{path} did not serve HTML from the candidate SHA")
        if body.count(BEACON) != 1 or rum_token.encode() not in body:
            raise RuntimeError(f"{path} did not inject the expected Web Analytics beacon")
        if status >= 400:
            request_id = str(uuid.UUID(headers["X-Request-ID"]))
            marker = rb'<code data-request-id(?:="")?>' + request_id.encode() + rb'</code>'
            if not re.search(marker, body):
                raise RuntimeError(f"{path} did not show the response request ID")
            print(f"HTTP {status} request ID {request_id}, Ray {headers.get('CF-Ray')}", flush=True)
    print(f"Web health and HTML smoke passed at {origin} at {sha}.", flush=True)


def external_targets(settings, path):
    """Find nested settings that name something outside the Worker, such as a log destination."""
    for key, value in settings.items():
        if isinstance(value, dict):
            yield from external_targets(value, f"{path}.{key}")
        elif not isinstance(value, (bool, int, float)):
            yield f"{path}.{key}"


def binding_faults(web):
    objects = web.get("durable_objects", {}).get("bindings", [])
    limits = web.get("ratelimits", [])
    migrations = web.get("migrations", [])
    for section, (key, fields, required) in PREVIEW_BINDINGS.items():
        entries = objects if section == "durable_objects" else web.get(section, [])
        names = [entry.get(key) for entry in entries]
        yield from (f"{name} is missing" for name in required - set(names))
        yield from (f"{name} has no isolated value" for name in names if name not in required or names.count(name) > 1)
        yield from (f"{entry.get(key)} needs exactly {', '.join(sorted(fields))}"
                    for entry in entries if entry.keys() != fields)
    for limit in limits:
        rate = limit.get("simple", {})
        if (rate.keys() != {"limit", "period"} or type(rate["limit"]) is not int or rate["limit"] < 1
                or rate["period"] not in (10, 60)):
            yield f"{limit.get('name')} needs a positive limit and a period of 10 or 60 seconds"
    created = {name for migration in migrations for name in migration.get("new_sqlite_classes", [])}
    for entry in objects:
        expected = PREVIEW_OBJECTS.get(entry.get("name"))
        if expected and (entry.get("class_name") != expected or expected not in created):
            yield f"{entry['name']} needs class {expected} from this Worker's migrations"
    if any("transferred_classes" in migration for migration in migrations):
        yield "migrations take objects from another Worker"
    if web["assets"].get("binding") != "ASSETS":
        yield "ASSETS is missing"


def isolate(web, api):
    """Give a preview its own value for every production setting, or refuse to deploy it."""
    faults = [f"web {fault}" for fault in binding_faults(web)]
    for role, settings, allowed in (("web", web, PREVIEW_WEB_SETTINGS), ("api", api, PREVIEW_SETTINGS)):
        for unused in ("analytics_engine_datasets", "tail_consumers", "triggers"):
            settings.pop(unused, None)
        variables = settings["vars"]
        flags = {name for name, value in variables.items() if value in ("true", "false")}
        shared = {*(settings.keys() - allowed), *(variables.keys() - flags - {"APP_NAME", "GIT_SHA"}),
                  *external_targets(settings["observability"], "observability")}
        faults += [f"{role} {name} has no isolated value" for name in shared]
        faults += [f"{role} {name} is missing" for name in {"APP_NAME", "GIT_SHA"} - variables.keys()]
        variables.update(dict.fromkeys(flags, "false"))
    if faults:
        raise RuntimeError(f"The preview cannot be isolated from production: {'; '.join(sorted(faults))}")
    for limit in web["ratelimits"]:
        limit["namespace_id"] = PREVIEW_RATE_LIMITS[limit["name"]]


def stage(config, sha, site_key, rum_token, keep=False):
    web, api = config["web"], config["api"]
    isolate(web, api)
    site = f"ts-riaklo-{site_key}"
    for role, settings in config.items():
        settings["name"] = f"{site}-{role}"
    web["workers_dev"] = api["workers_dev"] = True
    web["services"][0]["service"] = api["name"]
    database = web["d1_databases"][0]
    database["database_name"] = f"{site}-db"
    scripts = {role: f"workers/scripts/{config[role]['name']}" for role in ("web", "api")}
    for script in scripts.values():
        status, _ = cf("GET", f"{script}/settings", statuses=(200, 404))
        if status != 404 and not keep:
            raise RuntimeError("The isolated Worker name is already in use")
    _, host = cf("GET", "workers/subdomain")
    subdomain = host.get("subdomain", "")
    if not re.fullmatch(r"[a-z0-9-]+", subdomain):
        raise RuntimeError("The Cloudflare account needs a workers.dev subdomain")
    # A kept site is redeployed on every push, so it reuses its database.
    _, existing = cf("GET", f"d1/database?name={database['database_name']}") if keep else (None, [])
    created = next((d for d in existing if d["name"] == database["database_name"]), None)
    if created is None:
        _, created = cf("POST", "d1/database", {"name": database["database_name"]}, statuses=(200, 201))
    database_id = database["database_id"] = str(uuid.UUID(created["uuid"]))
    with ExitStack() as cleanup:
        delete_statuses = (200, 204, 404)
        if not keep:
            cleanup.callback(cf, "DELETE", f"d1/database/{database_id}", statuses=delete_statuses)
            # Reverse dependency order at exit. Keep cleaning up if one deletion fails.
            cleanup.callback(cf, "DELETE", scripts["api"], statuses=delete_statuses)
            cleanup.callback(cf, "DELETE", scripts["web"], statuses=delete_statuses)
        deploy(api)
        deploy(web, rum_token=rum_token)
        for role, script in scripts.items():
            _, settings = cf("GET", f"{script}/settings")
            observability = settings.get("observability") or {}
            if not (observability.get("enabled") and observability.get("logs", {}).get("enabled")
                    and observability.get("traces", {}).get("enabled")):
                raise RuntimeError(f"The test {role} Worker must enable Workers Logs and Traces")
        print("Workers Logs and Traces are enabled on both test Workers.", flush=True)
        headers, body = smoke_request(f"https://{api['name']}.{subdomain}.workers.dev", "/not-found", 404)
        api_request_id = str(uuid.UUID(headers["X-Request-ID"]))
        if f"request ID {api_request_id}".encode() not in body:
            raise RuntimeError("Storage Worker errors must show a request ID")
        web_url = f"https://{web['name']}.{subdomain}.workers.dev"
        smoke(web_url, sha, rum_token)
    if keep:
        # The PR preview stays up until its cleanup workflow deletes it.
        with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a") as output:
            output.write(f"web_url={web_url}\n")
        print(f"Kept the isolated Workers and D1 database for {site} at {web_url}.", flush=True)
    else:
        print(f"Deleted the isolated Workers and D1 database for {site}.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("test", "production", "dry-run"))
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--site-key", default="driveprodpipe")
    parser.add_argument("--keep-site", action="store_true", help="leave the test site up for its cleanup workflow")
    args = parser.parse_args()
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if args.target == "test" and os.environ.get("GIT_SHA"):
        # A PR preview deploys the commit CI built, while this checkout is main.
        sha = os.environ["GIT_SHA"]
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            parser.error("GIT_SHA must be a full commit SHA")
    config = configs(args.bundle.resolve(), sha)
    if args.target == "dry-run":
        for settings in config.values():
            deploy(settings, dry_run=True)
        return
    token = os.environ.get("CF_WEB_ANALYTICS_TOKEN")
    if token and not re.fullmatch(r"[a-fA-F0-9]{32}", token):
        parser.error("The Web Analytics token must be a 32-character hexadecimal value")
    if args.target == "test":
        if not re.fullmatch(r"drive[a-z0-9]{1,30}", args.site_key):
            parser.error("The test site needs a Drive row key")
        stage(config, sha, args.site_key, token or secrets.token_hex(16), args.keep_site)
        return
    # Only the production workflow, running main's own commit, may deploy production.
    ref = os.environ.get("GITHUB_REF", "")
    if (ref != "refs/heads/main"
            or os.environ.get("GITHUB_SHA") != sha
            or os.environ.get("GITHUB_WORKFLOW_REF") !=
            f"{os.environ.get('GITHUB_REPOSITORY')}/.github/workflows/deploy-production.yml@{ref}"
            or os.environ.get("DRIVE_CORE_PROD_LIVE") != "true"):
        raise RuntimeError("Drive production requires the deploy-production workflow and live core")
    if not token:
        raise RuntimeError("The production Worker requires its Web Analytics token")
    if (config["api"]["vars"]["KOFRA_TENANT_ENABLED"] != "false"
            or config["web"]["vars"]["DRIVE_LIFECYCLE_ENABLED"] != "false"
            or config["web"]["vars"]["DRIVE_ABUSE_ENABLED"] != "false"
            or config["web"]["vars"]["DRIVE_CORE_SSO_ENABLED"] != "false"):
        raise RuntimeError("Activating storage, retention, abuse handling or shared sign-in requires the live beta release")
    database = config["web"]["d1_databases"][0]
    database_id = str(uuid.UUID(os.environ["DRIVE_PRODUCTION_D1_ID"]))
    _, remote = cf("GET", f"d1/database/{database_id}")
    if remote.get("name") != database["database_name"]:
        raise RuntimeError("The production D1 database name does not match the deployment config")
    database["database_id"] = database_id
    deploy(config["tail"])
    deploy(config["api"])
    deploy(config["web"], rum_token=token)
    print(f"Deployed Drive Workers at {sha}.", flush=True)


if __name__ == "__main__":
    main()
