"""Verify the rollback switches on a synthetic lifecycle lane."""
import hashlib
import json
import os
import sys
import time
import uuid

from smoke import browser


ACTIVE = str(uuid.UUID(int=1, version=4))
TRASHED = str(uuid.UUID(int=2, version=4))
PENDING = str(uuid.UUID(int=3, version=4))
PAYLOAD = b'a' * 10_000_000


def upload(request, operation, status=200, id=ACTIVE, **fields):
    body = json.dumps(dict(operation=operation, id=id, **fields)).encode()
    payload, headers = request('/api/upload', status, method='POST', body=body)
    result = json.loads(payload)
    if status >= 400:
        assert result['problem'] == 'readOnly'
        assert result['requestId'] == headers['x-request-id']
    return result


def start(request, id, name, size, status=200):
    return upload(request, 'start', status, id=id, name=name, size=size, parent=None)


def sign_in(base, key):
    _, request, form = browser(base)
    form('/?/signIn', 303, previewKey=key)
    return request, form


def prepare(base, key):
    _, _, guest_form = browser(base)
    page, _ = guest_form('/?/signIn', 403, previewKey='invalid-key')
    assert b'The preview key could not be verified' in page and b'Retry sign-in' in page

    started = time.monotonic()
    request, form = sign_in(base, key)
    assert b'Upload file' in request('/', html=True)[0]
    chunk = start(request, ACTIVE, 'Active.bin', len(PAYLOAD))['partBytes']
    for number, offset in enumerate(range(0, len(PAYLOAD), chunk), 1):
        segment = memoryview(PAYLOAD)[offset:offset + chunk]
        # Send the fixture at the CX gate's 10 Mbps uplink speed.
        part_started = time.monotonic()
        def paced_part():
            for n in range(0, len(segment), 65_536):
                end = min(n + 65_536, len(segment))
                time.sleep(max(0, part_started + end / 1_250_000 - time.monotonic()))
                yield segment[n:end]
        request(f'/api/upload/{ACTIVE}/{number}', method='PUT', body=paced_part())
    assert upload(request, 'complete')['size'] == len(PAYLOAD)
    elapsed = time.monotonic() - started
    assert elapsed < 120, elapsed
    print(f'Synthetic sign-in and 10 MB upload completed in {elapsed:.1f} s at 10 Mbps.', flush=True)

    start(request, TRASHED, 'Trash.bin', 0)
    upload(request, 'complete', id=TRASHED)
    form('/?/trash', id=TRASHED)
    start(request, PENDING, 'Pending.bin', 1)
    for n in range(49):
        form('/?/folder', name=f'Synthetic folder {n:02d}', folder='')
    return request, form


def verify_pause(base, key, new_key):
    _, _, guest_form = browser(base)
    page, headers = guest_form('/?/signIn', 503, previewKey=new_key)
    assert b'New enrollment is paused' in page and headers.get('set-cookie') is None
    request, form = sign_in(base, key)
    page, _ = request('/', html=True)
    assert b'Sign out' in page
    print('Pause refused a new account and allowed an enrolled account to sign in again.', flush=True)
    return request, form


def verify_read_only(base, request, form):
    page, _ = request('/', html=True)
    assert b'This workspace is read-only' in page
    assert b'Upload file' not in page and b'New folder' not in page
    data_page, _ = request('/data', html=True)
    assert b'Download export manifest' in data_page and b'Close workspace' not in data_page
    for action, fields in [
        ('/?/folder', dict(name='Blocked folder', folder='')),
        ('/?/rename', dict(id=ACTIVE, name='Changed.bin')),
        ('/?/move', dict(id=ACTIVE, folder='')),
        ('/?/trash', dict(id=ACTIVE)),
        ('/?/discard', dict(id=PENDING)),
        ('/data?/restore', dict(id=TRASHED)),
        ('/data?/close', dict(confirm='close')),
    ]:
        page, _ = form(action, 503, **fields)
        assert b'The workspace is read-only' in page
    start(request, str(uuid.uuid4()), 'Blocked.bin', 1, 503)
    response, headers = request(f'/api/upload/{PENDING}/1', 503, method='PUT', body=b'a')
    assert json.loads(response)['problem'] == 'readOnly'
    assert json.loads(response)['requestId'] == headers['x-request-id']
    upload(request, 'complete', 503, id=PENDING)
    upload(request, 'abort', 503, id=PENDING)

    digest = hashlib.sha256(PAYLOAD).digest()
    request(f'/api/download/{ACTIVE}', measure=(digest, len(PAYLOAD)))
    _, guest, _ = browser(base)
    guest('/api/export', 401)
    files = {}
    pages = 0
    path = '/api/export'
    while path:
        raw, _ = request(path)
        manifest = json.loads(raw)
        assert manifest['origin'] == base
        pages += 1
        for entry in manifest['entries']:
            assert entry['id'] not in files
            files[entry['id']] = entry
        path = manifest['next']
    assert pages >= 2 and len(files) == 51 and PENDING not in files
    assert files[ACTIVE]['name'] == 'Active.bin' and files[ACTIVE]['trashedAt'] is None
    assert files[TRASHED]['trashedAt'] is not None
    guest(files[ACTIVE]['download'], measure=(digest, len(PAYLOAD)))
    guest(files[TRASHED]['download'], measure=(hashlib.sha256(b'').digest(), 0))
    print('Read-only blocked library and upload mutations. Download and both export pages matched, including retained Trash.', flush=True)


if __name__ == '__main__':
    base = os.environ['TRANSFER_TEST_URL']
    key = os.environ['PREVIEW_KEY']
    phase = sys.argv[1]
    if phase == 'prepare':
        prepare(base, key)
    elif phase == 'rollback':
        request, form = verify_pause(base, key, os.environ['PREVIEW_SECOND_KEY'])
        verify_read_only(base, request, form)
    else:
        raise SystemExit('Expected prepare or rollback')
