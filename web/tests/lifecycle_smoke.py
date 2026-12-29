"""Probe the deployed lifecycle routes with synthetic files before and after the clock shift."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import re
import sys
import urllib.parse
import uuid

from smoke import browser

BASE = os.environ["TRANSFER_TEST_URL"].rstrip("/")
NAMESPACE = uuid.UUID("93221c57-d1a6-4672-bea7-10d373e01068")
SAME = str(uuid.uuid5(NAMESPACE, "same"))
TRASH = str(uuid.uuid5(NAMESPACE, "trash"))
ACTIVE = str(uuid.uuid5(NAMESPACE, "active"))
RETENTION = timedelta(days=30)
PAYLOAD = b"a" * (5 * 1024 * 1024) + b"b" * 31
OTHER = {SAME: b"", TRASH: PAYLOAD}


def sign_in(key):
    _, request, form = browser(BASE)
    form("/?/signIn", 303, previewKey=os.environ[key])
    return request, form


def upload(request, id, name, payload, parent=None):
    def command(operation, **fields):
        request("/api/upload", method="POST", body=json.dumps({"operation": operation, "id": id, **fields}).encode())

    command("start", name=name, size=len(payload), parent=parent)
    for i, offset in enumerate(range(0, len(payload), 5 * 1024 * 1024), 1):
        request(f"/api/upload/{id}/{i}", method="PUT", body=payload[offset:offset + 5 * 1024 * 1024])
    command("complete")


def manifest(request):
    entries = {}
    next_page = "/api/export"
    while next_page:
        data, headers = request(next_page)
        assert "private" in headers["Cache-Control"] and "no-store" in headers["Cache-Control"]
        assert headers["Referrer-Policy"] == "no-referrer"
        assert headers["Content-Disposition"] == 'attachment; filename="drive-export.json"'
        page = json.loads(data)
        assert page["version"] == 1 and page["origin"] == BASE
        for entry in page["entries"]:
            assert entry["id"] not in entries
            entries[entry["id"]] = entry
        next_page = page["next"]
    return entries


def deadlines(request):
    page, _ = request("/data", html=True)
    stamps = re.findall(rb'<time datetime="([^"]+)">[^<]+ UTC</time>', page)
    return [datetime.fromisoformat(stamp.decode()) for stamp in stamps]


def check_exports(request, expected):
    grants = {}
    for id, entry in manifest(request).items():
        if entry["kind"] == "folder":
            assert entry["download"] is None
            continue
        assert entry["size"] == len(expected[id])
        grant = entry["download"]
        payload, headers = guest(grant)
        assert "no-store" in headers["Cache-Control"]
        assert hashlib.sha256(payload).digest() == hashlib.sha256(expected[id]).digest()
        params = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(grant).query))
        params["id"] = str(uuid.uuid4())
        guest("/api/export/download?" + urllib.parse.urlencode(params), 404)
        grants[id] = grant
    assert grants.keys() == expected.keys()
    return grants


_, guest, _ = browser(BASE)
a, a_form = sign_in("PREVIEW_KEY")
b, b_form = sign_in("PREVIEW_SECOND_KEY")
phase = sys.argv[1]
if sha := os.getenv("TRANSFER_TEST_SHA"):
    assert json.loads(guest("/health")[0])["revision"] == sha

if phase == "prepare":
    guest("/api/export", 401)
    a_form("/?/folder", name="Export subtree", folder="")
    page, _ = a("/", html=True)
    folder = re.search(rb'/\?folder=([a-f0-9-]{36})">Export subtree</a>', page)[1].decode()
    upload(a, SAME, "Shared ID A.txt", PAYLOAD, folder)
    upload(b, SAME, "Shared ID B.txt", OTHER[SAME])
    upload(b, TRASH, "Shared Trash ID B.txt", OTHER[TRASH])
    upload(a, TRASH, "Age out.txt", b"")
    upload(a, ACTIVE, "Keep until close.txt", PAYLOAD)
    b_form("/?/trash", 404, id=folder)
    a_form("/?/trash", id=folder)
    a(f"/?folder={folder}", 404, html=True)
    a(f"/api/download/{SAME}", 404)
    assert b"Export subtree" in a("/data", html=True)[0]
    b_form("/data?/restore", 404, id=folder)
    check_exports(a, {SAME: PAYLOAD, TRASH: b"", ACTIVE: PAYLOAD})
    a_form("/data?/restore", id=folder)
    assert hashlib.sha256(a(f"/api/download/{SAME}")[0]).digest() == hashlib.sha256(PAYLOAD).digest()
    before = datetime.now(timezone.utc)
    a_form("/?/trash", id=TRASH)
    expiry, = deadlines(a)
    assert before + RETENTION - timedelta(milliseconds=1) <= expiry <= datetime.now(timezone.utc) + RETENTION
    print("Trash and restore round-tripped; export hashes match active and trashed files.")
elif phase == "aged":
    a_form("/data?/restore", 404, id=TRASH)
    assert b"Age out.txt" not in a("/data", html=True)[0]
    assert TRASH not in manifest(a)
    assert b(f"/api/download/{TRASH}")[0] == OTHER[TRASH]
    check_exports(b, OTHER)
elif phase == "close":
    a_form("/data?/restore", 404, id=TRASH)
    assert b"Age out.txt" not in a("/data", html=True)[0]
    a_form("/data?/close", 400)
    a_form("/?/trash", id=SAME)
    before = datetime.now(timezone.utc)
    a_form("/data?/close", 303, confirm="close")
    expiry, trash_expiry = deadlines(a)
    assert before + RETENTION - timedelta(milliseconds=1) <= expiry <= datetime.now(timezone.utc) + RETENTION
    assert expiry == trash_expiry
    a_form("/data?/close", 303, confirm="close")
    assert deadlines(a) == [expiry, expiry]
    a_form("/?/folder", 409, name="Closed folder", folder="")
    check_exports(a, {SAME: PAYLOAD, ACTIVE: PAYLOAD})
    check_exports(b, OTHER)
    assert a(f"/api/download/{ACTIVE}")[0] == PAYLOAD
    print("Closure shows the deletion deadline and keeps active files and Trash available for export.")
elif phase == "grace":
    expiry, trash_expiry = deadlines(a)
    assert expiry == trash_expiry
    expires_ms = int(expiry.timestamp() * 1000)
    for link in check_exports(a, {SAME: PAYLOAD, ACTIVE: PAYLOAD}).values():
        params = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(link).query))
        assert int(params["expires"]) == expires_ms
    assert a(f"/api/download/{ACTIVE}")[0] == PAYLOAD
    print("Full export remains available near the closure deadline, including Trash older than 30 days.")
elif phase in {"expired", "removed"}:
    a("/api/export", 410)
    a(f"/api/download/{ACTIVE}", 404)
    _, redirect = a("/", 303, html=True)
    assert redirect["Location"] == "/data"
    assert b"The download window for this workspace has ended." in a("/data", html=True)[0]
    if BASE.startswith("http:"):
        a(f"/api/download/{ACTIVE}?fixtureLifecycleOff=1", 404)
    check_exports(b, OTHER)
    assert b(f"/api/download/{SAME}")[0] == OTHER[SAME]
    print("Expired member lost access; the other member's same-ID objects still match their original hashes.")
else:
    raise SystemExit("Unknown phase")
