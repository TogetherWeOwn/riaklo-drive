"""Exercise the same member-facing routes on local workerd and the workers.dev site."""
import base64
import hashlib
import json
import os
import re
import uuid
from urllib.parse import urlencode

from smoke import browser

base = os.environ["TRANSFER_TEST_URL"].rstrip("/")
part_bytes = 5 * 1024 * 1024


def member(key=None):
    _, send, form = browser(base)
    if key:
        form("/?/signIn", 303, previewKey=os.environ[key])
        assert b"Sign out" in send("/", html=True)[0], "sign-in failed"
    return send


def request(client, path, status=200, method="GET", body=None, origin=base):
    if isinstance(body, dict):
        body = json.dumps(body).encode()
    return client(path, status, method=method, body=body, origin=origin, html=path == "/")

def command(client, operation, id, status=200, **details):
    return json.loads(request(client, "/api/upload", status, "POST", {
        "operation": operation, "id": id, **details,
    })[0])


def put(client, id, part, body, status=200):
    return request(client, f"/api/upload/{id}/{part}", status, "PUT", body)


if revision := os.environ.get("TRANSFER_TEST_SHA"):
    payload, _ = request(member(), "/health")
    assert json.loads(payload)["revision"] == revision
    assert b"beacon.min.js" in request(member(), "/")[0], "Web Analytics beacon missing"

owner = member("PREVIEW_KEY")
other = member("PREVIEW_SECOND_KEY")
guest = member()
id = str(uuid.uuid4())
name = "Fixture é " + id + ".txt"
details = {"parent": None, "name": name, "size": part_bytes + 31}
download = f"/api/download/{id}"
start = command(owner, "start", id, **details)
assert start == {"id": id, "partBytes": part_bytes, "acceptedPartDigests": []}
request(owner, download, 404)
request(guest, download, 401)
command(guest, "start", str(uuid.uuid4()), 401, **details)
command(other, "complete", id, 404)
command(other, "abort", id, 404)
put(other, id, 1, b"x", 404)
request(owner, "/api/upload", 403, "POST", {"operation": "abort", "id": id}, origin="https://elsewhere.test")
for fetch_site in ("cross-site", "same-site", None):
    extra = {"Sec-Fetch-Site": fetch_site} if fetch_site is not None else None
    owner("/api/upload", 403, method="POST", body=json.dumps({"operation": "abort", "id": id}).encode(),
          origin="null", extra_headers=extra)
assert command(owner, "complete", id, 409)["problem"] == "incomplete"
put(owner, id, 2, b"b" * 31, 409)
put(owner, id, 1, b"a" * part_bytes)
# Drop the client and sign in again. The existing member can recover the same
# ticket, and replaying the accepted bytes does not replace the S3 part.
owner = member("PREVIEW_KEY")
digest = base64.b64encode(hashlib.sha256(b"a" * part_bytes).digest()).decode()
assert command(owner, "start", id, **details)["acceptedPartDigests"] == [digest]
assert command(owner, "start", id, 409, **{**details, "size": details["size"] + 1})["problem"] == "duplicate"
assert b"Resume upload" in request(owner, "/")[0]
assert b"Resume upload" not in request(other, "/")[0]
assert json.loads(put(owner, id, 1, b"c" * part_bytes, 409)[0])["problem"] == "partMismatch"
put(owner, id, 1, b"a" * part_bytes)
put(owner, id, 2, b"b" * 31)
completed = command(owner, "complete", id)
assert completed["id"] == id and completed["size"] == details["size"]
assert command(owner, "complete", id) == completed
request(other, download, 404)
request(owner, download + "?grant=" + str(uuid.uuid4()), 404)
payload, headers = request(owner, download)
assert payload == b"a" * part_bytes + b"b" * 31
assert headers["Content-Type"] == "application/octet-stream"
assert headers["Content-Disposition"].startswith("attachment; filename*=UTF-8''Fixture%20%C3%A9%20")
assert headers["Location"] is None
etag = headers["ETag"]
assert re.fullmatch(r'"[0-9a-f]{64}"', etag or "")
assert headers["Cache-Control"] == "private, no-cache, no-transform"
assert headers["Vary"] == "Cookie"
assert headers["Accept-Ranges"] == "bytes"

cached = {"If-None-Match": '"word,comma", W/' + etag, "Range": "bytes=0-5"}
cached_body, cached_headers = owner(download, 304, extra_headers=cached)
assert cached_body == b""
assert cached_headers["ETag"] == etag
assert cached_headers["Cache-Control"] == headers["Cache-Control"]
assert cached_headers["Vary"] == "Cookie"
for client, status in ((other, 404), (guest, 401)):
    _, denied = client(download, status, extra_headers=cached)
    assert denied["ETag"] is None and "no-store" in denied["Cache-Control"]

metadata, head = owner(download, method="HEAD")
assert metadata == b"" and head["ETag"] == etag
assert head["Content-Length"] == str(len(payload))
partial, resume = owner(download, 206, extra_headers={
    "Range": f"bytes={part_bytes - 1}-", "If-Range": etag,
})
assert partial == b"a" + b"b" * 31
assert resume["Content-Range"] == f"bytes {part_bytes - 1}-{len(payload) - 1}/{len(payload)}"
assert resume["ETag"] == etag
suffix, _ = owner(download, 206, extra_headers={"Range": "bytes=-3"})
assert suffix == b"bbb"
restarted, _ = owner(download, extra_headers={"Range": "bytes=-3", "If-Range": "W/" + etag})
assert restarted == payload
_, unsatisfiable = owner(download, 416, extra_headers={"Range": f"bytes={len(payload)}-"})
assert unsatisfiable["Content-Range"] == f"bytes */{len(payload)}"
assert "no-store" in unsatisfiable["Cache-Control"]
assert re.search(rb'data-storage-bytes="' + str(details["size"]).encode() + rb'"', request(owner, "/")[0])
assert name.encode() not in request(other, "/")[0]
new_name = f"Renamed {id}.txt"
owner("/?/rename", method="POST", body=urlencode({"id": id, "name": new_name}).encode(),
      content="application/x-www-form-urlencoded", html=True)
renamed, renamed_headers = owner(download, extra_headers={"If-None-Match": etag})
assert renamed == payload and renamed_headers["ETag"] != etag
assert renamed_headers["Content-Disposition"].endswith("Renamed%20" + id + ".txt")

aborted = str(uuid.uuid4())
command(owner, "start", aborted, **{**details, "name": f"{aborted}.txt"})
put(owner, aborted, 1, b"a" * part_bytes)
command(owner, "abort", aborted)
command(owner, "abort", aborted)
request(owner, f"/api/download/{aborted}", 404)

empty = str(uuid.uuid4())
command(owner, "start", empty, **{"parent": None, "name": empty, "size": 0})
assert command(owner, "complete", empty)["size"] == 0
assert request(owner, f"/api/download/{empty}")[0] == b""
owner(f"/api/download/{empty}", 416, extra_headers={"Range": "bytes=0-"})
owner("/?/signOut", 303, method="POST", body=b"", content="application/x-www-form-urlencoded", html=True)
_, signed_out = owner(download, 401, extra_headers={"If-None-Match": renamed_headers["ETag"]})
assert signed_out["ETag"] is None and "no-store" in signed_out["Cache-Control"]

print("Transfer smoke passed (owner scope, interruption and replay, completion recovery, presigned download, cleanup of pending upload).")
