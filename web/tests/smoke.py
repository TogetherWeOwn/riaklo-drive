"""Exercise the synthetic workspace on a local Worker or an isolated test site."""
import hashlib
import http.cookiejar
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def browser(base):
    url = urllib.parse.urlsplit(base)
    assert not url.path and not url.query and not url.fragment and url.username is None
    local = url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost")
    lane = url.scheme == "https" and re.fullmatch(r"ts-[\w-]+\.[\w-]+\.workers\.dev", url.hostname or "")
    assert local or lane, "Only local Workers and workers.dev test sites are accepted"
    cookies = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPCookieProcessor(cookies))

    def request(path, status=200, *, method="GET", body=None, content="application/json", html=False, origin=base, cookie=None, measure=None, authorization=None, extra_headers=None):
        assert path.startswith("/") and not path.startswith("//")
        headers = {"Accept": "text/html" if html else "application/json",
                   "User-Agent": "DrivePreviewSmoke/1.0"}
        if origin is not None:
            headers["Origin"] = origin
        headers.update(extra_headers or {})
        if authorization is not None:
            headers["Authorization"] = authorization
        if cookie is not None:
            headers["Cookie"] = cookie
        if body is not None:
            headers["Content-Type"] = content
        req = urllib.request.Request(base + path, data=body, method=method, headers=headers)
        started = time.monotonic()
        try:
            response = opener.open(req, timeout=30)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            expected = status if isinstance(status, tuple) else (status,)
            request_id = response.headers.get("x-request-id")
            detail = (method, path.split("?")[0], response.status, expected,
                      request_id or response.headers.get("cf-ray", "request ID unavailable"))
            assert response.status in expected, detail
            assert request_id and re.fullmatch(r"[a-f\d-]{36}", request_id), detail
            if measure:
                expected_digest, expected_size = measure
                chunk = response.read(1)
                first_byte = time.monotonic() - started
                digest = hashlib.sha256()
                size = 0
                while chunk:
                    size += len(chunk)
                    digest.update(chunk)
                    chunk = response.read(64 * 1024)
                assert size == expected_size and digest.digest() == expected_digest, detail
                return first_byte
            payload = response.read()
            if html and response.status != 303:
                assert payload.count(b"static.cloudflareinsights.com/beacon.min.js") == 1, detail
            if html and response.status >= 400:
                assert request_id.encode() in payload, detail
            return payload, response.headers

    def form(path, status=200, **fields):
        # What a browser sends for a native form on a page with no-referrer.
        return request(path, status, method="POST", body=urllib.parse.urlencode(fields).encode(),
                       content="application/x-www-form-urlencoded", html=True,
                       origin="null", extra_headers={"Sec-Fetch-Site": "same-origin"})

    return cookies, request, form


def smoke(base, preview_key, revision=None):
    cookies, request, form = browser(base)
    lane = base.startswith("https:")

    def upload(status=200, **fields):
        return request("/api/upload", status, method="POST", body=json.dumps(fields).encode())

    health, _ = request("/health")
    result = json.loads(health)
    assert result["status"] == "ok" and result["app"]
    if revision:
        assert result["revision"] == revision
    page, _ = request("/", html=True)
    assert b"Open preview" in page and b"Welcome.txt" not in page
    request("/unmatched", 404, html=True)
    error, headers = form("/?/signIn", 403, previewKey="incorrect")
    assert headers["x-request-id"].encode() in error
    form("/?/signIn", 303, previewKey=preview_key)
    session = next(iter(cookies))
    if lane:
        assert session.name.startswith("__Host-") and session.secure
    forged = session.value.split(".")[0] + "." + str(uuid.uuid4())
    page, _ = request("/", html=True, cookie=f"{session.name}={forged}")
    assert b"Open preview" in page and b"Welcome.txt" not in page
    cookies.set_cookie(session)

    page, _ = request("/", html=True)
    assert b"Welcome.txt" in page and b"16 MB" in page
    form("/?/folder", name="Smoke folder", folder="")
    page, _ = request("/", html=True)
    match = re.search(rb'/\?folder=([a-f\d-]{36})">Smoke folder</a>', page)
    assert match, "New folder is absent from the listing"
    folder = match[1].decode()
    page, _ = request("/?folder=" + folder, html=True)
    assert b"This folder is empty" in page
    assert b"Smoke folder" in page

    abandoned = str(uuid.uuid4())
    upload(operation="start", id=abandoned, parent=folder, name="abandoned.txt", size=1024)
    page, _ = request("/?folder=" + folder, html=True)
    assert b"Upload pending" in page and b"Discard upload abandoned.txt" in page
    form(f"/?/discard&folder={folder}", id=abandoned)
    page, _ = request("/?folder=" + folder, html=True)
    assert b"abandoned.txt" not in page

    upload_id = str(uuid.uuid4())
    data = b"synthetic upload\n" * 70000
    payload, _ = upload(operation="start", id=upload_id, parent=folder, name="payload.txt", size=len(data))
    part_bytes = json.loads(payload)["partBytes"]
    assert len(data) > part_bytes
    upload(409, operation="complete", id=upload_id)
    for index, start in enumerate(range(0, len(data), part_bytes), start=1):
        request(f"/api/upload/{upload_id}/{index}", method="PUT",
                body=data[start:start + part_bytes], content="application/octet-stream")
    upload(operation="complete", id=upload_id)
    upload(operation="complete", id=upload_id)
    page, _ = request("/?folder=" + folder, html=True)
    assert page.count(b">payload.txt</span>") == 1
    form(f"/?/rename&folder={folder}", id=upload_id, name="Renamed.txt")
    page, _ = request("/?folder=" + folder, html=True)
    assert b"Renamed.txt" in page and b">payload.txt</span>" not in page

    _, headers = request("/api/download/" + upload_id, 303)
    signed = headers["location"]
    assert signed.startswith("/api/download/")
    downloaded, headers = request(signed)
    assert downloaded == data
    assert "Renamed.txt" in headers["content-disposition"]
    request("/api/upload", 403, method="POST", body=b"{}", origin="https://invalid.example")
    form("/?/delete", id=folder, status=409)
    form(f"/?/delete&folder={folder}", id=upload_id)
    request(signed, 404, html=True)
    form("/?/delete", id=folder)
    form("/?/signOut", 303)
    page, _ = request("/", html=True)
    assert b"Open preview" in page
    print("Preview smoke passed: sign-in, folders, multipart upload, download, rename, delete, quota, RUM and request IDs.")


if __name__ == "__main__":
    smoke(sys.argv[1], os.environ["DRIVE_PREVIEW_KEY"], os.getenv("DRIVE_PREVIEW_SHA"))
