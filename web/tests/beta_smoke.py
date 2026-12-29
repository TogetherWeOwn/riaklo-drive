"""Verify beta admission and storage using synthetic accounts on a fresh test site."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import time
import uuid

from smoke import browser

BASE = os.environ["TRANSFER_TEST_URL"].rstrip("/")
MAX_BYTES = 250_000_000
PART_BYTES = 5 * 1024 * 1024
SAMPLE_BYTES = PART_BYTES + 31


def sign_in(key):
    cookies, request, form = browser(BASE)
    body, headers = form("/?/signIn", (303, 403), previewKey=os.environ[key])
    if not cookies:
        assert b"The beta has reached its invitation limit." in body
        assert headers["x-request-id"].encode() in body
        return None
    return request


def command(client, operation, id, status=200, **details):
    payload, headers = client("/api/upload", status, method="POST", body=json.dumps({
        "operation": operation, "id": id, **details
    }).encode())
    result = json.loads(payload)
    if result and result.get("problem"):
        assert result["requestId"] == headers["x-request-id"]
    return result


def start(client, id, size, status=200):
    return command(client, "start", id, status, parent=None, name=f"{id}.bin", size=size)


def page(client, remaining):
    body, _ = client("/", html=True)
    assert f'data-storage-remaining="{remaining}"'.encode() in body, body[:200]
    return body


with ThreadPoolExecutor(max_workers=2) as pool:
    invites = ["PREVIEW_KEY", "PREVIEW_SECOND_KEY"]
    signed_in = list(pool.map(sign_in, invites))
    assert sum(bool(client) for client in signed_in) == 1
    index = 0 if signed_in[0] else 1
    owner = signed_in[index]
    second_session = sign_in(invites[index])
    assert second_session and not sign_in(invites[1 - index])
    if revision := os.getenv("TRANSFER_TEST_SHA"):
        assert json.loads(owner("/health")[0])["revision"] == revision

    before = MAX_BYTES + SAMPLE_BYTES
    assert b"of 5 GB available" in page(owner, before)
    assert start(owner, str(uuid.uuid4()), MAX_BYTES + 1, 413)["problem"] == "tooLarge"
    sample = str(uuid.uuid4())
    assert start(owner, sample, SAMPLE_BYTES, 503)["problem"] == "unavailable"
    assert sample.encode() not in page(owner, before)
    assert start(owner, sample, SAMPLE_BYTES)["id"] == sample
    page(owner, MAX_BYTES)

    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    a = pool.submit(start, owner, first, MAX_BYTES, (200, 409))
    b = pool.submit(start, second_session, second, MAX_BYTES, (200, 409))
    results = [a.result(), b.result()]
    assert sum("id" in result for result in results) == 1, results
    winner, loser = (first, second) if "id" in results[0] else (second, first)
    assert any(result.get("problem") == "quota" for result in results)
    assert start(second_session, winner, MAX_BYTES)["id"] == winner
    assert start(owner, str(uuid.uuid4()), 1, 409)["problem"] == "quota"
    page(owner, 0)

    owner(f"/api/upload/{sample}/1", method="PUT", body=b"a" * PART_BYTES)
    owner(f"/api/upload/{sample}/2", method="PUT", body=b"b" * 31)
    assert command(owner, "complete", sample)["size"] == SAMPLE_BYTES
    page(owner, 0)
    if BASE.startswith("http:"):
        outage = "?fixtureStorageUnavailable=1"
        listing, headers = owner("/" + outage, html=True)
        assert sample.encode() in listing and b"data-storage-remaining" not in listing
        assert b"Storage availability could not be loaded." in listing
        assert headers["x-request-id"].encode() in listing
        for suffix in (outage, "?fixtureStorageUnavailable=fetch"):
            payload, headers = owner(f"/api/download/{sample}{suffix}", 503)
            actual = json.loads(payload)
            assert actual["message"] == "The file could not be opened. Try the download again.", (suffix, actual)
            assert actual["requestId"] == headers["x-request-id"], (suffix, actual)
        html_error, headers = owner(f"/api/download/{sample}{outage}", 503, html=True)
        assert b"The file could not be opened. Try the download again." in html_error
        assert headers["x-request-id"].encode() in html_error
        upload_outage = dict(operation="start", id=str(uuid.uuid4()), parent=None, name="Outage.bin", size=1)
        owner("/api/upload" + outage, 503, method="POST", body=json.dumps(upload_outage).encode())
    print("Cohort admits one concurrent invite and retained plus reserved bytes stop at 5,000,000,000.", flush=True)

    # A failed abort keeps its reservation until alarm-driven deletion succeeds.
    assert command(owner, "abort", winner, 503)["problem"] == "unavailable"
    page(owner, 0)
    deadline = time.monotonic() + 100
    while time.monotonic() < deadline:
        body, _ = owner("/", html=True)
        if f'data-storage-remaining="{MAX_BYTES}"'.encode() in body:
            break
        time.sleep(3)
    else:
        raise AssertionError("Cleanup alarm did not restore storage")
    assert start(owner, winner, MAX_BYTES, 410)["problem"] == "expired", "A discarded upload started again"
    assert start(owner, loser, MAX_BYTES)["id"] == loser
    page(owner, 0)
    command(owner, "abort", loser)
    page(owner, MAX_BYTES)

print("Beta smoke passed. Failed initiation, cleanup retry, explicit abort, and remaining storage verified.")
