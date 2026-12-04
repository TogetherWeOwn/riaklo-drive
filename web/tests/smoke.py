"""Exercise the synthetic workspace on a local Worker or an isolated test site."""
import http.cookiejar
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def smoke(base, preview_key, revision=None):
    url = urllib.parse.urlsplit(base)
    assert not url.path and not url.query and not url.fragment and url.username is None
    local = url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost")
    lane = url.scheme == "https" and re.fullmatch(r"ts-[\w-]+\.[\w-]+\.workers\.dev", url.hostname or "")
    assert local or lane, "Only local Workers and workers.dev test sites are accepted"
    opener = urllib.request.build_opener(
        NoRedirect(), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
    )

    def request(path, status=200, *, method="GET", body=None, content="application/json", html=False, origin=base):
        assert path.startswith("/") and not path.startswith("//")
        headers = {"Accept": "text/html" if html else "application/json", "Origin": origin}
        if body is not None:
            headers["Content-Type"] = content
        req = urllib.request.Request(base + path, data=body, method=method, headers=headers)
        try:
            response = opener.open(req, timeout=30)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            payload = response.read()
            assert response.status == status, (path.split("?")[0], response.status, status)
            request_id = response.headers.get("x-request-id")
            assert request_id and re.fullmatch(r"[a-f\d-]{36}", request_id)
            if html and status != 303:
                assert payload.count(b"static.cloudflareinsights.com/beacon.min.js") == 1
            if html and status >= 400:
                assert request_id.encode() in payload
            return payload, response.headers

    def form(path, status=200, **fields):
        return request(path, status, method="POST", body=urllib.parse.urlencode(fields).encode(),
                       content="application/x-www-form-urlencoded", html=True)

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
    request("/api/upload", 401, method="POST", body=b"{}", origin="https://invalid.example")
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
