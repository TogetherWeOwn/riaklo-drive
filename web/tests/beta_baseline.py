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


def journey(base, size, first_use, metrics, resume=False):
    _, send, form = browser(base)
    started = time.monotonic()
    metrics['stage'] = 'sign_in'
    form('/?/signIn', 303, previewKey=os.environ['PREVIEW_KEY'])
    metrics['stage'] = 'listing'
    listing_start = time.monotonic()
    path = '/?folder=' + FOLDER
    page = send(path, html=True)[0]
    assert b'Sign out' in page, 'session could not list the fixture'
    metrics['listing_cold'] = time.monotonic() - listing_start
    listing_start = time.monotonic()
    send(path, html=True)
    metrics['listing_warm'] = time.monotonic() - listing_start
    file_id = str(uuid.uuid4())
    name = f'Baseline {file_id}.bin'
    details = {'id': file_id, 'parent': FOLDER, 'name': name, 'size': size}

    def upload(operation, **fields):
        data = json.dumps({'operation': operation, 'id': file_id, **fields}).encode()
        return json.loads(send('/api/upload', method='POST', body=data)[0])

    metrics['stage'] = 'upload'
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
    metrics['first_upload'] = time.monotonic() - started

    # Preserve the signed-in cookies while observing first byte before reading the rest.
    metrics['stage'] = 'download'
    start = time.monotonic()
    metrics['download_first_byte'] = send(f'/api/download/{file_id}', measure=(digest.digest(), size))
    metrics['download_complete'] = time.monotonic() - start
    metrics['verified_bytes'] = size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    args = parser.parse_args()
    utc = lambda: datetime.datetime.now(datetime.timezone.utc).isoformat()
    start = utc()
    # Keep concurrent tickets below the test adapter's limit of 16.
    sizes = [10_000_000] * 20 + [100_000_000] + [32_768] * 83
    results = [{} for _ in sizes]
    failures = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        jobs = [pool.submit(journey, args.origin, size, i < 20, results[i], resume=i == 0)
                for i, size in enumerate(sizes)]
        for i, job in enumerate(jobs):
            try:
                job.result()
            except (AssertionError, OSError, ValueError) as error:
                failures.append({'journey': i + 1, 'stage': results[i]['stage'], 'error_type': type(error).__name__})
    first_use = [result['first_upload'] for result in results[:20] if 'first_upload' in result]
    verified = [result for result in results if 'verified_bytes' in result]
    uploads = sum('first_upload' in result for result in results)
    transfer_attempts = uploads + sum(failure['stage'] == 'upload' for failure in failures)
    transfer_attempts += sum(result['stage'] == 'download' for result in results)
    timings = ['listing_cold', 'listing_warm', 'download_first_byte', 'download_complete']
    print(json.dumps({
        'from_utc': start, 'to_utc': utc(), 'journeys': len(sizes), 'verified_pairs': len(verified),
        'transfer_attempts': transfer_attempts, 'transfers_completed': uploads + len(verified),
        'first_use_within_120s': sum(time <= 120 for time in first_use),
        'first_use_p95_ms': percentile(first_use, .95),
        **{f'{name}_p95_ms': percentile([result[name] for result in results if name in result], .95) for name in timings},
        'verified_bytes': sum(result['verified_bytes'] for result in verified), 'failures': failures,
    }, indent=2))
    return 1 if failures else 0


if __name__ == '__main__':
    raise SystemExit(main())
