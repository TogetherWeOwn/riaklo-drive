"""Measure synthetic Drive HTTP journeys on a dedicated test site."""

import argparse
import concurrent.futures
import datetime
import hashlib
import json
import math
import os
import time
import uuid

from smoke import browser

FOLDER = '00000000-0000-4000-8000-000000000001'
CHUNK = b'a' * (5 * 1024 * 1024)
RATE = 10_000_000 / 8


def percentile(values, fraction):
    ordered = sorted(values)
    return round(ordered[math.ceil(len(ordered) * fraction) - 1] * 1000, 1) if ordered else None


def journey(base, size, first_use, resume=False):
    _, send, form = browser(base)
    started = time.monotonic()
    form('/?/signIn', 303, previewKey=os.environ['PREVIEW_KEY'])
    listing_start = time.monotonic()
    path = '/?folder=' + FOLDER
    page = send(path, html=True)[0]
    assert b'Sign out' in page, 'session could not list the fixture'
    cold = time.monotonic() - listing_start
    listing_start = time.monotonic()
    send(path, html=True)
    warm = time.monotonic() - listing_start
    file_id = str(uuid.uuid4())
    name = f'Baseline {file_id}.bin'
    details = {'id': file_id, 'parent': FOLDER, 'name': name, 'size': size}

    def upload(operation, **fields):
        data = json.dumps({'operation': operation, 'id': file_id, **fields}).encode()
        return json.loads(send('/api/upload', method='POST', body=data)[0])

    ticket = upload('start', **details)
    uploader = time.monotonic()
    digest = hashlib.sha256()
    sent = 0
    for number, offset in enumerate(range(0, size, ticket['partBytes']), 1):
        part = CHUNK[: min(ticket['partBytes'], size - offset)]
        digest.update(part)
        sent += len(part)
        body = part
        if first_use:
            # Yield one chunk per 64 KiB at the planned upload line rate.
            def paced(part=part, offset=offset):
                for n in range(0, len(part), 65_536):
                    delay = uploader + (offset + n) / RATE - time.monotonic()
                    if delay > 0:
                        time.sleep(delay)
                    yield part[n:n + 65_536]
            body = paced()
        send(f'/api/upload/{file_id}/{number}', method='PUT', body=body,
             content='application/octet-stream')
        if resume and number == 1:
            _, send, form = browser(base)
            form('/?/signIn', 303, previewKey=os.environ['PREVIEW_KEY'])
            assert len(upload('start', **details)['acceptedPartDigests']) == 1
    assert sent == size
    assert upload('complete')['size'] == size
    if resume:
        assert upload('complete')['id'] == file_id
        assert send(path, html=True)[0].count(f'>{name}</span>'.encode()) == 1
    first = time.monotonic() - started

    # Preserve the signed-in cookies while observing first byte before reading the rest.
    start = time.monotonic()
    first_byte = send(f'/api/download/{file_id}', measure=(digest.digest(), size))
    return first, cold, warm, first_byte, time.monotonic() - start


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    args = parser.parse_args()
    utc = lambda: datetime.datetime.now(datetime.timezone.utc).isoformat()
    start = utc()
    # Keep concurrent tickets below the test adapter's limit of 16.
    sizes = [10_000_000] * 20 + [100_000_000] + [32_768] * 79
    results = []
    failures = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        jobs = [pool.submit(journey, args.origin, size, i < 20, resume=i == 0) for i, size in enumerate(sizes)]
        for i, job in enumerate(jobs):
            try:
                results.append((i, job.result()))
            except (AssertionError, OSError, ValueError) as error:
                failures.append({'journey': i + 1, 'error_type': type(error).__name__})
    metrics = list(zip(*(values for _, values in results))) if results else [()] * 5
    _, cold, warm, first_byte, completion = metrics
    print(json.dumps({
        'from_utc': start, 'to_utc': utc(), 'journeys': len(sizes), 'verified_pairs': len(results),
        'first_use_within_120s': sum(i < 20 and vals[0] <= 120 for i, vals in results),
        'first_use_p95_ms': percentile([vals[0] for i, vals in results if i < 20], .95),
        'listing_cold_p95_ms': percentile(cold, .95), 'listing_warm_p95_ms': percentile(warm, .95),
        'download_first_byte_p95_ms': percentile(first_byte, .95),
        'download_complete_p95_ms': percentile(completion, .95),
        'verified_bytes': sum(sizes[i] for i, _ in results), 'failures': failures,
    }, indent=2))
    return 1 if failures else 0


if __name__ == '__main__':
    raise SystemExit(main())
