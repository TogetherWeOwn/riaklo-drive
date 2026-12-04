"""Exercise the same member-facing routes on local workerd and the workers.dev site."""
import base64
import hashlib
import json
import os
import re
import uuid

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
assert headers["Location"] is None and "no-store" in headers["Cache-Control"]
assert re.search(rb'data-storage-bytes="' + str(details["size"]).encode() + rb'"', request(owner, "/")[0])
assert name.encode() not in request(other, "/")[0]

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

print("Transfer smoke passed (owner scope, interruption and replay, completion recovery, presigned download, cleanup of pending upload).")
