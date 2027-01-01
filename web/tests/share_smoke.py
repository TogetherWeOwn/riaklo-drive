"""Prove share safety over HTTP against local Workers or an isolated workers.dev site."""
import html
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.parse
import uuid

from smoke import browser


base = os.environ["TRANSFER_TEST_URL"].rstrip("/")
expiry_fixture = Path(".svelte-kit/share-expiry-fixture")
withdrawn_receipt = b"Report received. This shared item is no longer available."


def member(key):
    _, send, form = browser(base)
    form("/?/signIn", 303, previewKey=os.environ[key])
    return send, form


def folder(send, form, name, parent=""):
    form("/?/folder", name=name, folder=parent)
    page, _ = send("/?folder=" + parent, html=True)
    return re.search(rb'/\?folder=([a-f0-9-]{36})">' + name.encode() + rb'</a>', page)[1].decode()


def upload(send, name, parent, id=None, data=b""):
    id = id or str(uuid.uuid4())
    endpoint = "/api/upload"
    start = dict(operation="start", id=id, name=name, parent=parent, size=len(data))
    send(endpoint, method="POST", body=json.dumps(start).encode())
    if data:
        chunk = 5 * 1024 * 1024
        for offset in range(0, len(data), chunk):
            send(f"{endpoint}/{id}/{offset // chunk + 1}", method="PUT", body=data[offset:offset+chunk])
    send(endpoint, method="POST", body=json.dumps(dict(operation="complete", id=id)).encode())
    return id


def create(form, target, hours=None):
    fields = {"id": target}
    if hours:
        fields["hours"] = hours
    page, _ = form("/links?/create", **fields)
    url = html.unescape(re.search(rb'id="share-url" value="([^"]+)"', page)[1].decode())
    assert url.startswith(base + "/share/")
    return url.removeprefix(base)


def open_link(client, url, max_age=None):
    path, query = url.split("?")
    payload, headers = client(path + "?" + query, 303)
    assert headers["Location"] == path and query.encode() not in payload
    cookie = headers["Set-Cookie"]
    assert "HttpOnly" in cookie and "SameSite=Lax" in cookie and "Path=" + path in cookie
    if base.startswith("https:"):
        assert "Secure" in cookie
    if max_age:
        cookie_age = int(re.search(r"Max-Age=(\d+)", cookie)[1])
        assert max_age + 3600 - 10 <= cookie_age <= max_age + 3600
    return path


def view(client, path, status=200):
    body, headers = client(path, status, html=True)
    assert headers["X-Robots-Tag"] == "noindex, nofollow"
    assert headers["Referrer-Policy"] == "no-referrer"
    assert "no-store" in headers["Cache-Control"]
    assert b'<meta name="robots" content="noindex, nofollow">' in body
    for private in (
        b"Preview account A", b"Preview account B", b"accountId", b"objectKey",
        b"4fb28b99-fb58-4396-8ca6-cc8450dee650", b"cf4ecb1b-6812-4244-a299-fcb65f6762db"
    ):
        assert private not in body
    if status == 200:
        assert b'href="#report">Report this</a>' in body
    return body


if sys.argv[1:] == ["natural-expiry"]:
    assert urllib.parse.urlsplit(base).hostname == "127.0.0.1"
    _, guest, report = browser(base)
    downloads = {}
    fixture = json.load(sys.stdin)
    for link in fixture["links"]:
        path = open_link(guest, link["url"])
        _, late_guest, _ = browser(base)
        _, headers = late_guest(link["url"] + "&fixtureExpiryDuringLookup", 303)
        assert headers["Location"] == path
        assert not any(value.startswith("drive_share=") for value in headers.get_all("Set-Cookie", []))
        download = path + link["download"]
        assert b'action="?/report#report"' in view(guest, path)
        guest(download)
        downloads[path] = (download, link["url"])

    # Keep both forms open and let the cookie jar apply Max-Age on its own.
    assert len(downloads) == 2
    time.sleep(max(0, fixture["expiresAt"] / 1000 + 1 - time.time()))
    receipts = {}
    for path, (download, url) in downloads.items():
        # A failed reopen in another tab must not reset the original cookie's lifetime.
        _, headers = guest(url + "&fixtureLibraryUnavailable", 303)
        assert headers["Location"] == path
        assert not any(value.startswith("drive_share=") for value in headers.get_all("Set-Cookie", []))
        view(guest, path, 404)
        guest(download, 404)
        page, headers = report(path + "?/report", 404, reason="child-safety")
        assert withdrawn_receipt in page, path
        receipts[path.rsplit("/", 1)[1]] = headers["x-request-id"]
    print(json.dumps(receipts))
    sys.exit(0)


admin_key = "Bearer " + os.environ["DRIVE_ABUSE_OPERATOR_KEY"]


def admin(send, body=None, status=200, auth=admin_key):
    payload, headers = send("/api/operator/abuse", status, authorization=auth,
                            method="POST" if body else "GET",
                            body=json.dumps(body).encode() if body else None)
    if status != 200:
        assert headers["x-request-id"].encode() in payload
    return json.loads(payload)


if sys.argv[1:] == ["expired"]:
    _, guest, _ = browser(base)
    path, item, key = expiry_fixture.with_suffix(".cookie").read_text().splitlines()
    # Send the already-issued cookie to distinguish D1 expiry from the cookie timer.
    _, headers = guest(path, 404, cookie="drive_share=" + key, html=True)
    assert headers["X-Robots-Tag"] == "noindex, nofollow"
    guest(path + "/download/" + item, 404, cookie="drive_share=" + key)
    page, headers = guest(path + "?/report", 404, method="POST", body=b"reason=child-safety",
                          content="application/x-www-form-urlencoded", html=True, origin="null",
                          extra_headers={"Sec-Fetch-Site": "same-origin"}, cookie="drive_share=" + key)
    assert withdrawn_receipt in page
    expiry_fixture.with_suffix(".report").write_text(headers["x-request-id"] + "\n")
    print("Server expiry denied an already-issued share cookie for both page and download.")
    sys.exit(0)

assert sys.argv[1:] in (["prepare"], ["prepare", "--local-read-only"])
local_read_only = "--local-read-only" in sys.argv
if revision := os.environ.get("TRANSFER_TEST_SHA"):
    _, guest, _ = browser(base)
    assert json.loads(guest("/health")[0])["revision"] == revision

owner, manage = member("PREVIEW_KEY")
other, other_manage = member("PREVIEW_SECOND_KEY")
cookies, guest, report = browser(base)
suffix = str(uuid.uuid4())[:8]
outer = folder(owner, manage, f"Private parent {suffix}")
root = folder(owner, manage, f"Shared folder {suffix}", outer)
nested = folder(owner, manage, f"Nested folder {suffix}", root)
outside = upload(owner, f"Private sibling {suffix}", outer)
bytes_ = b"a" * (5 * 1024 * 1024) + b"b" * 31
shared = upload(owner, f"Shared file {suffix}", nested, data=bytes_)
foreign = upload(other, f"Other member file {suffix}", None)
upload(other, f"Other member same ID {suffix}", None, id=shared)
other_manage("/links?/create", 409, id=root)
other_manage("/links?/create", 409, id=outside)
manage("/links?/create", 409, id=foreign)
manage("/links?/create", 400, id=root, hours="0")

direct = create(manage, shared)
folder_url = create(manage, root, "168")
direct_path = open_link(guest, direct, 86400)
folder_path = open_link(guest, folder_url, 604800)
assert direct.split("?key=")[1].encode() not in view(guest, direct_path)
assert f"Shared file {suffix}".encode() in view(guest, direct_path)
assert f"Nested folder {suffix}".encode() in view(guest, folder_path)
if local_read_only:
    # The abuse-only preview must never serve a file or folder link from the beta.
    view(guest, folder_path + "?fixtureBetaSharesOff", 404)
    guest(folder_path + "/download/" + shared + "?fixtureBetaSharesOff", 404)
    # A database error while a link opens must not make a good link look withdrawn.
    _, unlucky, _ = browser(base)
    _, retry_headers = unlucky(direct + "&fixtureLibraryUnavailable", 303, html=True)
    assert "Max-Age=3600" in retry_headers["Set-Cookie"].split("; ")
    assert b"This shared item is unavailable." not in view(unlucky, direct_path + "?fixtureLibraryUnavailable", 500)
    view(unlucky, direct_path)
assert f"Private parent {suffix}".encode() not in view(guest, folder_path)
assert f"Shared file {suffix}".encode() in view(guest, folder_path + "?item=" + nested)
assert f"Other member same ID {suffix}".encode() not in view(guest, folder_path + "?item=" + shared)
view(guest, folder_path + "?item=" + foreign, 404)
view(guest, folder_path + "?item=" + outer, 404)
view(guest, direct_path + "?item=" + root, 404)
guest(folder_path + "/download/" + outside, 404)
guest(folder_path + "/download/" + foreign, 404)
guest(direct_path + "/download/" + outside, 404)
guest("/api/download/" + shared, 401)
payload, headers = guest(folder_path + "/download/" + shared)
assert payload == bytes_ and "attachment" in headers["Content-Disposition"]
assert headers["Location"] is None and headers["X-Robots-Tag"] == "noindex, nofollow"

# Move in and out of a folder share without changing the file's direct grant.
manage("/?/move", 303, id=shared, folder=outer)
view(guest, folder_path + "?item=" + shared, 404)
guest(folder_path + "/download/" + shared, 404)
assert guest(direct_path + "/download/" + shared)[0] == bytes_
manage("/?/move", 303, id=shared, folder=nested)

revoked_url = create(manage, outside)
revoked = open_link(guest, revoked_url)
other_manage("/links?/revoke", 404, id=revoked.rsplit("/", 1)[1])
view(guest, revoked)
revoke_action = "/links?/revoke"
if local_read_only:
    page, _ = owner(f"/?folder={outer}&fixtureReadOnly", html=True)
    assert b"Share links" in page and b"/links?item=" not in page
    page, _ = owner(f"/links?item={outside}&fixtureReadOnly", html=True)
    assert b"This workspace is read-only." in page and b"Create link</button>" not in page
    manage("/links?/create&fixtureReadOnly", 503, id=outside)
    view(guest, revoked + "?fixtureReadOnly")
    revoke_action += "&fixtureReadOnly"
manage(revoke_action, id=revoked.rsplit("/", 1)[1])
guest(revoked_url, 303)
view(guest, revoked, 404)
guest(revoked + "/download/" + outside, 404)
# A visitor who still has the page open can report it. The queue names only an item the link covered.
late_reports = []
for item in (outside, shared):
    page, headers = report(revoked + "?/report&item=" + item, 404, reason="child-safety")
    assert b"Report received." in page
    late_reports.append(headers["x-request-id"])
_, _, stranger = browser(base)
page, _ = stranger(revoked + "?/report", 404, reason="child-safety")
assert b"Report received." not in page

expiry_url = create(manage, outside, "1")
expiry = open_link(guest, expiry_url, 3600)
view(guest, expiry)
expiry_fixture.write_text(expiry.rsplit("/", 1)[1] + "\n")
expiry_fixture.with_suffix(".cookie").write_text(expiry + "\n" + outside + "\n" + expiry_url.split("?key=")[1] + "\n")

# The owner finds and withdraws a file link made before folder sharing in the same list.
older_name = f"Older link {suffix}"
page, _ = manage(f"/sharing/{upload(owner, older_name, None)}?/create")
older_url = html.unescape(re.search(rb'id="public-link"[^>]+value="([^"]+)"', page)[1].decode())
older = open_link(guest, older_url.removeprefix(base), 604800)
view(guest, older)
assert older_name.encode() in owner("/links", html=True)[0]
other_manage("/links?/revoke", 404, id=older.rsplit("/", 1)[1])
guest(older + "/download")
manage("/links?/revoke", id=older.rsplit("/", 1)[1])
assert older_name.encode() not in owner("/links", html=True)[0]
view(guest, older, 404)
guest(older + "/download", 404)

_, attacker, _ = browser(base)
view(attacker, folder_path, 404)
attacker(folder_path + "?key=" + "0" * 64, 303)
view(attacker, folder_path, 404)
admin(other, status=404, auth=None)
admin(other, {"target": "file", "disabled": True, "reportId": str(uuid.uuid4())}, status=404, auth=None)
for origin, fetch_site in (("https://elsewhere.test", None), ("null", "same-site"), ("null", None)):
    extra = {"Sec-Fetch-Site": fetch_site} if fetch_site is not None else None
    rejected, headers = guest(folder_path + "?/report&item=" + shared, 403, method="POST",
                              body=b"reason=copyright", content="application/x-www-form-urlencoded",
                              origin=origin, html=False, extra_headers=extra)
    assert headers["x-request-id"].encode() in rejected
    owner("/links?/create", 403, method="POST", body=urllib.parse.urlencode({"id": shared}).encode(),
          content="application/x-www-form-urlencoded", html=True, origin=origin, extra_headers=extra)
report(folder_path + "?/report&item=" + shared, 400, reason="fabricated")
page, headers = report(folder_path + "?/report&item=" + shared, reason="copyright")
assert b"Report received." in page
queue = admin(guest)["reports"]
assert [(row["shareId"], row["fileId"]) for row in queue if row["requestId"] in late_reports] == [
    (revoked.rsplit("/", 1)[1], outside)] * 2
record = next(row for row in queue if row["requestId"] == headers["x-request-id"])
assert record["shareId"] == folder_path.rsplit("/", 1)[1]
assert record["fileId"] == shared and record["reason"] == "copyright" and record["createdAt"] > 0

file_disable = {"target": "file", "disabled": True, "reportId": record["requestId"]}
action = admin(guest, file_disable)
assert action["changed"] and action["repeatInfringerCount"] == 1
assert not admin(guest, file_disable)["changed"]
direct_link_id = direct_path.rsplit("/", 1)[1]
duplicate = admin(guest, {"target": "share", "disabled": True, "accountId": record["accountId"], "id": direct_link_id})
assert duplicate["changed"] and duplicate["repeatInfringerCount"] == 1
view(guest, direct_path, 404)
view(guest, folder_path + "?item=" + shared, 404)
assert f"Shared file {suffix}".encode() not in view(guest, folder_path + "?item=" + nested)
guest(folder_path + "/download/" + shared, 404)
guest(direct_path + "/download/" + shared, 404)
owner("/api/download/" + shared, 404)
assert other("/api/download/" + shared)[0] == b""

page, headers = report(folder_path + "?/report", reason="child-safety")
assert b"Report received." in page
folder_report = next(row for row in admin(guest)["reports"] if row["requestId"] == headers["x-request-id"])
action = admin(guest, {"target": "share", "disabled": True, "reportId": folder_report["requestId"]})
assert action["changed"] and action["repeatInfringerCount"] == 2
assert owner("/links", html=True)[0].count(b"Disabled by moderation") == 2
manage("/links?/revoke", id=direct_link_id)
assert owner("/links", html=True)[0].count(b"Disabled by moderation") == 1
view(guest, folder_path, 404)
view(guest, folder_path + "?item=" + nested, 404)

if local_read_only:
    trash_folder = folder(owner, manage, f"Trash folder {suffix}")
    trash_file = upload(owner, f"Trash file {suffix}", trash_folder)
    folder_in_trash = open_link(guest, create(manage, trash_folder))
    file_in_trash = open_link(guest, create(manage, trash_file))
    view(guest, folder_in_trash)
    view(guest, file_in_trash)
    manage("/?/trash", id=trash_folder)
    view(guest, folder_in_trash, 404)
    view(guest, file_in_trash, 404)
    page, headers = report(folder_in_trash + "?/report&item=" + trash_file, 404, reason="copyright")
    assert b"Report received." in page
    late = next(row for row in admin(guest)["reports"] if row["requestId"] == headers["x-request-id"])
    assert late["fileId"] == trash_file
    manage("/data?/restore", id=trash_folder)
    view(guest, folder_in_trash, 404)
    view(guest, file_in_trash, 404)

    other_path = open_link(guest, create(other_manage, foreign))
    view(guest, other_path)
    _, header = report(other_path + "?/report", reason="copyright")
    account_report = {"target": "account", "disabled": True, "reportId": header["x-request-id"]}
    assert admin(guest, account_report)["changed"]
    view(guest, other_path, 404)
    account_report["disabled"] = False
    assert admin(guest, account_report)["changed"]
    view(guest, other_path)
    other_manage("/data?/close", 303, confirm="close")
    view(guest, other_path, 404)
    assert b"Workspace closed" in other("/links", html=True)[0]

print("Share smoke passed for noindex, Web Analytics, same-account folder scope, member isolation, revocation, reports and immediate moderation.")
