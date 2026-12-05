"""Prove in-browser viewing on a local Worker or a workers.dev test site with synthetic files."""
import json
import os
import re
import uuid

from smoke import browser

BASE = os.environ["TRANSFER_TEST_URL"].rstrip("/")
TEXT_LIMIT = 256 * 1024
SEALED = "default-src 'none'; base-uri 'none'; form-action 'none'"
POLICIES = {
    "image": SEALED + "; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
    "text": SEALED + "; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
    "audio": SEALED + "; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
}
POLICIES["video"] = POLICIES["audio"]
PDF_POLICY = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'self'"


# The storage double keeps part sizes and serves repeated "a" bytes, so every file is synthetic
# "a" filler. The names and sizes drive the type, header and range behaviour proved here.
def filler(size):
    return b"a" * size


def member(key=None):
    _, send, form = browser(BASE)
    if key:
        form("/?/signIn", 303, previewKey=os.environ[key])
        assert b"Sign out" in send("/", html=True)[0], "sign-in failed"
    return send


owner, other, guest = member("PREVIEW_KEY"), member("PREVIEW_SECOND_KEY"), member()
folder_name = "View proof " + uuid.uuid4().hex[:8]


def upload(client, name, data, parent=None):
    id = str(uuid.uuid4())

    def command(operation, status=200, **fields):
        payload, _ = client("/api/upload", status, method="POST",
                            body=json.dumps({"operation": operation, "id": id, **fields}).encode())
        return json.loads(payload)

    command("start", parent=parent, name=name, size=len(data))
    if data:
        client(f"/api/upload/{id}/1", method="PUT", body=data, content="application/octet-stream")
    assert command("complete")["size"] == len(data)
    return id


def request(client, path, status=200, **options):
    return client(path, status, **options)


def view(client, id, status=200, **options):
    return request(client, f"/api/view/{id}", status, **options)


def page(client, id, status=200):
    return request(client, f"/view/{id}", status, html=True)


image, document, sample = filler(300), filler(700), filler(40)
files = {
    "image": upload(owner, "Synthetic view.PNG", image),
    "pdf": upload(owner, "Synthetic view.pdf", document),
    "text": upload(owner, "notes.md", sample),
    "audio": upload(owner, "tune.mp3", filler(1024)),
    "video": upload(owner, "clip.mp4", filler(2048)),
    "html": upload(owner, "page.html", filler(64)),
    "svg": upload(owner, "logo.svg", filler(64)),
    "unknown": upload(owner, "archive.bin", filler(2)),
    "huge": upload(owner, "big.log", filler(TEXT_LIMIT + 5000)),
}
# --- Access control: every other caller sees an absent file ----------------------------
for name, id in files.items():
    body, headers = view(other, id, 404)
    assert json.loads(body)["requestId"] == headers["x-request-id"], name
    html, headers = page(other, id, 404)
    assert headers["x-request-id"].encode() in html, name
    assert b"static.cloudflareinsights.com" in html
    view(guest, id, 401)
    request(guest, f"/view/{id}", 401, html=True)
    assert b"viewer-stage" not in html and image[:8] not in html
assert b"Synthetic view" not in request(other, "/", html=True)[0]
missing = str(uuid.uuid4())
view(owner, missing, 404)
page(owner, missing, 404)
page(owner, "not-an-id", 404)
view(owner, "not-an-id", 404)

# --- Allow-listed types stream inline with sealed headers -------------------------------
for key, (served, policy, frame) in {
    "image": ("image/png", POLICIES["image"], "DENY"),
    "pdf": ("application/pdf", PDF_POLICY, "SAMEORIGIN"),
    "text": ("text/plain; charset=utf-8", POLICIES["text"], "DENY"),
    "audio": ("audio/mpeg", POLICIES["audio"], "DENY"),
    "video": ("video/mp4", POLICIES["video"], "DENY"),
}.items():
    body, headers = view(owner, files[key])
    assert headers["content-type"] == served, (key, headers["content-type"])
    assert headers["content-disposition"].startswith("inline; filename*=UTF-8''"), key
    assert headers["x-content-type-options"] == "nosniff", key
    assert headers["content-security-policy"] == policy, (key, headers["content-security-policy"])
    assert headers["x-frame-options"] == frame, key
    assert headers["accept-ranges"] == "bytes" and headers["vary"] == "Cookie"
    assert headers["cache-control"] == "private, no-cache, no-transform"
    assert "set-cookie" not in headers
assert view(owner, files["image"])[0] == image
assert view(owner, files["pdf"])[0] == document
assert view(owner, files["text"])[0] == sample

media = filler(2048)
partial, headers = view(owner, files["video"], 206, extra_headers={"Range": "bytes=100-199"})
assert partial == media[100:200] and headers["content-range"] == f"bytes 100-199/{len(media)}"
assert headers["content-type"] == "video/mp4" and headers["content-disposition"].startswith("inline;")
view(owner, files["video"], 416, extra_headers={"Range": f"bytes={len(media)}-"})
head, headers = view(owner, files["image"], method="HEAD")
assert head == b"" and headers["content-length"] == str(len(image)) and headers["content-type"] == "image/png"
etag = headers["etag"]
assert view(owner, files["image"], 304, extra_headers={"If-None-Match": etag})[0] == b""
# A browser copies a 304's headers into its stored response, so the sealed policy must repeat.
pdf_etag = view(owner, files["pdf"], method="HEAD")[1]["etag"]
_, revalidated = view(owner, files["pdf"], 304, extra_headers={"If-None-Match": pdf_etag})
assert revalidated["content-security-policy"] == PDF_POLICY and revalidated["x-frame-options"] == "SAMEORIGIN"
assert revalidated["x-content-type-options"] == "nosniff" and revalidated["content-type"] == "application/pdf"
_, revalidated = view(owner, files["image"], 304, extra_headers={"If-None-Match": etag})
assert revalidated["content-security-policy"] == POLICIES["image"] and revalidated["x-frame-options"] == "DENY"
# The inline view and the attachment never share a validator or a disposition.
_, download = request(owner, f"/api/download/{files['image']}", method="HEAD")
assert download["content-disposition"].startswith("attachment;") and download["etag"] != etag
assert download["content-type"] == "application/octet-stream"

# --- HTML, SVG and unlisted types are forced to download --------------------------------
for key in ("html", "svg", "unknown"):
    body, headers = view(owner, files[key])
    assert headers["content-disposition"].startswith("attachment; filename*=UTF-8''"), key
    assert headers["content-type"] == "application/octet-stream", key
    assert headers["x-content-type-options"] == "nosniff" and "sandbox" in headers["content-security-policy"], key
    assert body == filler(len(body)) and len(body) > 0, key
    _, location = request(owner, f"/view/{files[key]}", 303, html=True)
    assert location["location"] == f"/api/download/{files[key]}", key

# --- The viewer page -----------------------------------------------------------------
html, headers = page(owner, files["image"])
text = html.decode()
assert f'<img src="/api/view/{files["image"]}"' in text and 'alt="Synthetic view.PNG"' in text
assert 'href="/"' in text and "Back to files" in text and "Download" in text
assert f'href="/api/download/{files["image"]}"' in text
assert headers["x-frame-options"] == "DENY" and "no-store" in headers["cache-control"]
policy = headers["content-security-policy"]
assert "media-src 'self'" in policy and "object-src 'self'" in policy and "frame-ancestors 'none'" in policy
assert "unsafe-inline" not in re.search(r"script-src[^;]*", policy)[0] and "unsafe-eval" not in policy
assert text.count("<script") == 1 and "beacon.min.js" in text, "The viewer ships no client script besides Web Analytics"
assert "<title>Synthetic view.PNG · " in text and "data-request-reference" in text
assert re.search(r'Request ID <code data-request-reference(?:="")?>' + headers["x-request-id"] + "</code>", text)

html, headers = page(owner, files["pdf"])
assert f'<object data="/api/view/{files["pdf"]}" type="application/pdf"' in html.decode()
html, _ = page(owner, files["audio"])
assert f'<audio controls="" preload="metadata" src="/api/view/{files["audio"]}"' in html.decode()
html, _ = page(owner, files["video"])
assert f'<video controls="" playsinline="" preload="metadata" src="/api/view/{files["video"]}"' in html.decode()

html, _ = page(owner, files["text"])
assert filler(40).decode() in html.decode() and "Showing the first" not in html.decode()
html, _ = page(owner, files["huge"])
text = html.decode()
assert "Showing the first 256 KB of " in text
shown = re.search(r'<pre class="[^"]*"[^>]*>(.*?)</pre>', text, re.S)[1]
assert shown == "a" * TEXT_LIMIT, len(shown)

# --- The file list offers Open only for viewable types ---------------------------------
listing = request(owner, "/", html=True)[0].decode()
for key in ("image", "pdf", "text", "audio", "video", "huge"):
    assert f'href="/view/{files[key]}"' in listing, key
for key in ("html", "svg", "unknown"):
    assert f"/view/{files[key]}" not in listing and f'href="/api/download/{files[key]}"' in listing, key
assert "Open Synthetic view.PNG" in listing

# --- The session ends the view -------------------------------------------------------
owner("/?/signOut", 303, method="POST", body=b"", content="application/x-www-form-urlencoded", html=True)
view(owner, files["image"], 401, extra_headers={"If-None-Match": etag})
request(owner, f"/view/{files['image']}", 401, html=True)
print("View smoke passed: owner scope, type allow-list, sealed headers, ranges, download fallback, viewer pages and RUM.")
