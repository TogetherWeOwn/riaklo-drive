"""Prove the public share and operator routes on a synthetic test Worker."""
import html
import json
import os
import re
import sys
import uuid
from urllib.parse import urlsplit

from smoke import browser

base = os.environ["TRANSFER_TEST_URL"].rstrip("/")
operator_key = "Bearer " + os.environ["DRIVE_ABUSE_OPERATOR_KEY"]
operator_url = "/api/operator/abuse"

guest_cookies, guest, report = browser(base)
if sys.argv[1:] == ["off"]:
    guest("/share/" + str(uuid.uuid4()), 404, html=True)
    guest(operator_url, 404, authorization=operator_key, html=True)
    print("Abuse routes remain off with the flag disabled.")
    sys.exit()

if revision := os.environ.get("TRANSFER_TEST_SHA"):
    assert json.loads(guest("/health")[0])["revision"] == revision

_, owner, owner_form = browser(base)
_, other, other_form = browser(base)
owner_form("/?/signIn", 303, previewKey=os.environ["PREVIEW_KEY"])
other_form("/?/signIn", 303, previewKey=os.environ["PREVIEW_SECOND_KEY"])
file_id = str(uuid.uuid4())
manage = "/sharing/" + file_id
download = "/api/download/" + file_id
for operation in ("start", "complete"):
    owner("/api/upload", method="POST", body=json.dumps({
        "id": file_id, "operation": operation, "name": "Safety fixture.txt", "size": 0, "parent": None
    }).encode())

other(manage, 404, html=True)
other_form(manage + "?/create", 404)
assert manage.encode() in owner("/", html=True)[0]
created, share_headers = owner_form(manage + "?/create")
assert "no-store" in share_headers["Cache-Control"]
link = urlsplit(html.unescape(re.search(rb'id="public-link"[^>]+value="([^"]+)', created)[1].decode()))
share = link.path
credential = share + "?" + link.query
assert link.scheme + "://" + link.netloc == base
assert share.startswith("/share/") and re.fullmatch(r"key=[a-f0-9]{64}", link.query)
owner_form(manage + "?/create", 409)
# Read-only mode pauses new links but still leads the owner to one they want to withdraw.
assert manage.encode() in owner("/?fixtureReadOnly", html=True)[0]
assert b"Revoke link" in owner(manage + "?fixtureReadOnly", html=True)[0]
guest(share, 404, html=True)
guest(share + "/download", 404)
_, redirect = guest(credential, 303, html=True)
assert redirect["Location"] == share and "noindex" in redirect["X-Robots-Tag"]
assert link.query.encode() not in redirect["Set-Cookie"].encode()
assert len(guest_cookies) == 1 and next(iter(guest_cookies)).path == share
page, headers = guest(share, html=True)
assert b"Report this" in page and b'content="noindex, nofollow"' in page
assert b"Safety fixture.txt" in page and b"Preview account A" not in page
assert b"4fb28b99-fb58-4396-8ca6-cc8450dee650" not in page and link.query.encode() not in page
assert "noindex" in headers["X-Robots-Tag"] and "no-store" in headers["Cache-Control"]
payload, headers = guest(share + "/download")
assert payload == b"" and headers["Content-Disposition"].startswith("attachment;")
assert headers["Location"] is None and "noindex" in headers["X-Robots-Tag"]

encoded_share = share.replace("/share/", "/%73hare/", 1)
_, alias_redirect = guest(encoded_share + "?" + link.query, 303, html=True)
assert "noindex" in alias_redirect["X-Robots-Tag"]
_, alias_page = guest(alias_redirect["Location"], html=True)
assert "noindex" in alias_page["X-Robots-Tag"]

for origin, fetch_site in (("https://elsewhere.test", None), ("null", "same-site"), ("null", None)):
    extra = {"Sec-Fetch-Site": fetch_site} if fetch_site is not None else None
    guest(share + "?/report", 403, method="POST", body=b"reason=child-safety", html=True,
          content="application/x-www-form-urlencoded", origin=origin, extra_headers=extra)
    owner(manage + "?/create", 403, method="POST", body=b"", html=True,
          content="application/x-www-form-urlencoded", origin=origin, extra_headers=extra)
report(share + "?/report", 400, reason="bad")
receipt, headers = report(share + "?/report", reason="child-safety")
report_id = headers["x-request-id"]
assert b"Report received" in receipt and report_id.encode() in receipt

guest(operator_url, 404, html=True)
owner(operator_url, 404, html=True)
guest(operator_url, 404, authorization="Bearer " + "x" * 64, html=True)
reports = json.loads(guest(operator_url + "?report=" + report_id, authorization=operator_key)[0])["reports"]
assert len(reports) == 1 and reports[0]["requestId"] == report_id and reports[0]["reason"] == "child-safety"
case = reports[0]

def moderate(target, id, disabled, status=200):
    response, headers = guest(operator_url, status, method="POST", body=json.dumps({
        "target": target, "id": id, "accountId": case["accountId"], "disabled": disabled
    }).encode(), authorization=operator_key)
    result = json.loads(response)
    assert result["requestId"] == headers["x-request-id"]
    return result

moderate("file", str(uuid.uuid4()), True, 404)
export_url = next(entry["download"] for entry in json.loads(owner("/api/export")[0])["entries"] if entry["id"] == file_id)
guest(export_url)
for target, id in (("share", case["shareId"]), ("file", file_id), ("account", case["accountId"])):
    assert moderate(target, id, True)["changed"]
    assert not moderate(target, id, True)["changed"]
    guest(share + "/download", 404)
    guest(share, 404, html=True)
    if target == "file":
        owner(download, 404)
        guest(export_url, 404)
    if target == "account":
        owner(download, 401)
        guest(export_url, 404)
        owner_form("/?/signIn", 403, previewKey=os.environ["PREVIEW_KEY"])
        assert b"Sign out" in other("/", html=True)[0]
    assert moderate(target, id, False)["changed"]
    guest(share + "/download")
    guest(export_url)

owner_form("/?/signIn", 303, previewKey=os.environ["PREVIEW_KEY"])
other_form(manage + "?/revoke", 404, shareId=case["shareId"])
guest(share + "/download")
owner_form(manage + "?/revoke", 303, shareId=case["shareId"])
_, headers = guest(share + "/download", 404)
assert "noindex" in headers["X-Robots-Tag"]
# A visitor who still has the page open can report the withdrawn link.
assert b"Report received." in report(share + "?/report", 404, reason="other")[0]
assert moderate("share", case["shareId"], True)["changed"]
assert moderate("share", case["shareId"], False)["changed"]
guest(share + "/download", 404)
replacement, _ = owner_form(manage + "?/create")
link = urlsplit(html.unescape(re.search(rb'id="public-link"[^>]+value="([^"]+)', replacement)[1].decode()))
guest(link.path + "?" + link.query, 303, html=True)
guest(link.path + "/download")
owner_form("/?/trash", id=file_id)
guest(link.path + "/download", 404)
owner_form("/data?/restore", id=file_id)
owner(download)
guest(link.path + "/download", 404)
print("Share, report, operator access, disable, restore and owner revocation passed.")
