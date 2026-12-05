"""Check rendered routes and their first-load assets on the bundled local Worker."""

import html
import json
import os
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from uuid import uuid4

from smoke import browser


BEACON = "https://static.cloudflareinsights.com/beacon.min.js"
TOKEN = "00000000000000000000000000000000"
CLIENT = Path(".svelte-kit/cloudflare/client")
MANIFEST = Path(".svelte-kit/output/client/.vite/manifest.json")
BUDGETS = Path("tests/route_budgets.json")


class PageAssets(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.beacons = []
        self.urls = set()
        self.inline_stylesheets = set()
        self.references = []
        self.nodes = set()
        self.bytes = {"js": 0, "css": 0}
        self.inline = None
        self.read_reference = None

    def handle_starttag(self, tag, attributes):
        attributes = dict(attributes)
        if tag == "script":
            src = attributes.get("src")
            if src == BEACON:
                self.beacons.append(json.loads(attributes["data-cf-beacon"])["token"])
            if src:
                self.urls.add(src)
            else:
                self.inline = "js"
        if tag == "style":
            self.inline = "css"
        if tag == "link":
            if attributes.get("rel") == "stylesheet" and "disabled" in attributes:
                # SvelteKit leaves a disabled link for each stylesheet inlined into the HTML.
                self.inline_stylesheets.add(attributes["href"])
            elif attributes.get("rel") in ("stylesheet", "modulepreload", "preload"):
                self.urls.add(attributes["href"])
        if tag == "code":
            for marker in ("data-request-id", "data-request-reference"):
                if marker in attributes:
                    self.read_reference = marker
                    break

    def handle_data(self, data):
        if self.read_reference:
            self.references.append((self.read_reference, data))
        if self.inline:
            self.bytes[self.inline] += len(data.encode())
        if self.inline == "js":
            # Hydration can load an entry that's absent from the preload list.
            self.urls.update(re.findall(r'import\(["\']([^"\']+\.js)["\']\)', data))
            if nodes := re.search(r"\bnode_ids:\s*\[([\d, ]+)\]", data):
                self.nodes.update(int(node) for node in nodes[1].split(","))

    def handle_endtag(self, tag):
        if tag == "code":
            self.read_reference = None
        if tag in ("script", "style"):
            self.inline = None

    def totals(self, url, headers, manifest):
        for value in headers.get_all("Link", []):
            self.urls.update(re.findall(r"<([^>]+)>", value))
        current = urlsplit(url)
        paths = {urlsplit(urljoin(url, asset)) for asset in self.urls}
        files = {asset.path.lstrip("/") for asset in paths if asset.netloc == current.netloc}
        route_nodes = {f"nodes/{node}" for node in self.nodes}
        entries = [
            key for key, entry in manifest.items()
            if entry["file"] in files or entry.get("name") in route_nodes
        ]
        visited = set()
        while entries:
            key = entries.pop()
            if key in visited:
                continue
            visited.add(key)
            entry = manifest[key]
            files.add(entry["file"])
            files.update(entry.get("css", []))
            entries.extend(entry.get("imports", []))
        inline_paths = {urlsplit(urljoin(url, asset)).path.lstrip("/") for asset in self.inline_stylesheets}
        for file in files - inline_paths:
            kind = Path(file).suffix.lstrip(".")
            if kind in self.bytes:
                self.bytes[kind] += (CLIENT / file).stat().st_size
        return self.bytes


def check_page(response, url, marker, manifest, *, reference=None):
    body, headers = response
    markup = body.decode()
    assert marker in markup, (url, marker)
    assert headers.get_content_type() == "text/html", url
    page = PageAssets()
    page.feed(markup)
    assert page.beacons == [TOKEN], url
    if reference:
        assert page.references == [(reference, headers["x-request-id"])], (url, reference, page.references)
    return page.totals(url, headers, manifest)


def check_json(response):
    body, headers = response
    assert headers.get_content_type() == "application/json"
    parsed = json.loads(body)
    assert parsed["requestId"] == headers["x-request-id"]
    return parsed


def main():
    base = os.environ["TRANSFER_TEST_URL"].rstrip("/")
    manifest = json.loads(MANIFEST.read_text())
    _, guest, guest_form = browser(base)
    _, member, form = browser(base)
    routes = {
        "/": (guest, "/", "Open preview"),
        "/support": (guest, "/support", "Help and FAQs"),
        "/support/contact": (guest, "/support/contact", "Contact support"),
        "/support/export": (guest, "/support/export", "How to export your files"),
        "/support/report": (guest, "/support/report", "Report a problem"),
    }
    form("/?/signIn", 303, previewKey=os.environ["PREVIEW_KEY"])
    measured = {"@workspace": check_page(member("/", html=True), base + "/", "My files", manifest)}
    file_id = str(uuid4())
    for action, fields in [
        ("start", dict(parent=None, name="Synthetic file", size=0)),
        ("complete", {}),
    ]:
        member("/api/upload", method="POST", body=json.dumps(dict(operation=action, id=file_id, **fields)).encode())
    view_id = str(uuid4())
    for action, fields in [
        ("start", dict(parent=None, name="Synthetic view.png", size=0)),
        ("complete", {}),
    ]:
        member("/api/upload", method="POST", body=json.dumps(dict(operation=action, id=view_id, **fields)).encode())
    created, _ = form("/links?/create", id=file_id)
    link = html.unescape(re.search(rb'id="share-url" value="([^"]+)"', created)[1].decode())
    share = urlsplit(link)
    _, redirect = guest(share.path + "?" + share.query, 303)
    assert redirect["location"] == share.path
    routes.update({
        "/data": (member, "/data", "Trash and export"),
        "/links": (member, "/links", "Share links"),
        "/share/[id]": (guest, share.path, "Synthetic file"),
        "/sharing/[id]": (member, "/sharing/" + file_id, "Share Synthetic file"),
        "/search": (member, "/search", "Enter part of a file or folder name"),
        "/view/[id]": (member, "/view/" + view_id, "Synthetic view.png"),
    })
    discovered = {
        "/" + file.parent.relative_to("src/routes").as_posix().removeprefix(".")
        for file in Path("src/routes").rglob("+page.svelte")
    }
    assert discovered == routes.keys(), (discovered - routes.keys(), routes.keys() - discovered)
    for route, (request, path, marker) in routes.items():
        measured[route] = check_page(request(path, html=True), base + path, marker, manifest)

    check_page(
        guest_form("/?/signIn", 403, previewKey="incorrect"), base + "/",
        "The preview key could not be verified.", manifest, reference="data-request-reference",
    )
    for name, path, expected, marker in [
        ("@not-found", "/missing-observability-page", 404, "Request ID"),
        ("@sign-in-required", "/data", 401, "Request ID"),
    ]:
        measured[name] = check_page(
            guest(path, expected, html=True), base + path, marker, manifest, reference="data-request-id",
        )

    form_options = dict(method="POST", body=b"message=fixture", content="application/x-www-form-urlencoded")
    # This local Worker lacks the support database and limiter.
    support = "/support/contact"
    measured["@unavailable"] = check_page(
        guest(support, 503, html=True, **form_options), base + support,
        "Support messages are temporarily unavailable", manifest, reference="data-request-reference",
    )
    failure = check_json(guest(support, 503, **form_options))
    assert failure["type"] == "failure" and failure["requestId"] in failure["data"]

    # Exercise the outer Worker's HTML error renderer and the framework's pre-hook JSON rejection.
    cross_site = dict(form_options, origin="https://elsewhere.example.test")
    measured["@fallback"] = check_page(
        guest(share.path + "?/report", 403, html=True, **cross_site),
        base + share.path, "Report could not be submitted", manifest, reference="data-request-id",
    )
    check_json(guest(support, 403, **cross_site))
    check_json(guest("/api/upload", 401, method="POST", body=b"{}"))
    check_json(guest("/api/search?q=synthetic", 401))
    # A rejected query keeps the search form and shows the request reference.
    check_page(
        form("/search", 400, q="x" * 121), base + "/search", "Search for 1 to 120 characters", manifest,
        reference="data-request-reference",
    )
    # The query rides in a POST body, so a result page's URL, and the RUM beacon, never carry it.
    check_page(form("/search", q="synthetic"), base + "/search", "Synthetic file", manifest)
    check_json(member("/api/search?q=" + "x" * 121, 400))
    check_json(member("/api/search", 400))
    # Its native forms need a same-origin Origin header, which the stricter referrer policy would drop.
    assert member("/search", html=True)[1]["referrer-policy"] == "same-origin"
    # With the flag off the box, the page and the API all vanish, for signed-in members too.
    assert b'role="search"' in member("/", html=True)[0]
    assert b'role="search"' not in member("/?fixtureSearchOff=1", html=True)[0]
    check_page(
        form("/search?fixtureSearchOff=1", 404, q="synthetic"), base + "/search", "Request ID", manifest,
        reference="data-request-id",
    )
    member("/search?fixtureSearchOff=1", 404, html=True)
    check_json(member("/api/search?q=synthetic&fixtureSearchOff=1", 404))

    if os.environ.get("PRINT_ROUTE_BUDGETS") == "1":
        print(json.dumps(measured, indent=2))
        return
    baseline = json.loads(BUDGETS.read_text())
    assert baseline.keys() == measured.keys(), "Update the route budget inventory"
    for route, assets in measured.items():
        for kind, size in assets.items():
            limit = baseline[route][kind]
            assert type(limit) is int and limit >= 0, (route, kind, limit)
            assert size * 10 <= limit * 11, f"{route} {kind}: {size} bytes exceeds 110% of {limit}"
    print(f"Checked RUM, request references and first-load bundle budgets for {len(measured)} route states")


if __name__ == "__main__":
    main()
