"""Exercise the D1-backed list and move UI with two synthetic browser sessions."""
import json
import os
import re
import sys
from html import unescape
from urllib.parse import urlencode

from smoke import browser


def fixture_id(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def smoke(base, key_a, key_b, revision=None, fixture_count=1000):
    _, request_a, form_a = browser(base)
    _, request_b, form_b = browser(base)
    _, request_visitor, form_visitor = browser(base)
    a_folder, projects, drafts, a_file, b_folder, b_file = map(fixture_id, range(1, 7))
    storage_a = f'data-storage-bytes="{123 + sum(range(1, fixture_count + 1))}"'

    def html(request, path="/", status=200):
        return request(path, status, html=True)[0].decode()

    def href(page, label):
        match = re.search(r'<a href="([^"]+)">' + re.escape(label) + r'</a>', page)
        assert match, label
        return unescape(match[1])

    assert "Open preview" in html(request_visitor)
    form_visitor("/?/move", 401, id=a_file, folder=projects)
    form_visitor("/?/signIn", 403, previewKey="incorrect")
    if revision:
        health, _ = request_visitor("/health")
        assert json.loads(health)["revision"] == revision

    form_a("/?/signIn", 303, previewKey=key_a)
    form_b("/?/signIn", 303, previewKey=key_b)
    root_a, root_b = html(request_a), html(request_b)
    assert storage_a in root_a and "B notes.txt" not in root_a
    assert 'data-storage-bytes="456"' in root_b and "A notes.txt" not in root_b
    assert "Fixture files" not in root_b and "B files" not in root_a

    html(request_a, f"/?folder={b_folder}", 404)
    html(request_b, f"/?folder={a_folder}", 404)
    html(request_b, f"/?move={a_file}", 404)
    form_b("/?/move", 404, id=a_file, folder=b_folder)
    form_b("/?/rename", 404, id=a_file, name="Wrong account")
    form_a("/?/move", 404, id=a_file, folder=b_folder)
    form_a("/?/move", 404, id=b_file, folder=projects)
    form_a("/?/move", 409, id=projects, folder=drafts)
    form_a("/?/move", 409, id=projects, folder=projects)
    form_a("/?/rename", 409, id=projects, name="Fixture files")
    html(request_a, f"/?folder={a_folder}&after=broken", 400)

    # Name search covers only the signed-in member's own rows, with each hit's folder path.
    def search(request, status=200, **query):
        return json.loads(request("/api/search?" + urlencode(query), status)[0])

    request_visitor("/api/search?q=notes", 401)
    form_visitor("/search", 401, q="notes")
    html(request_visitor, "/search", 401)
    assert [(hit["id"], hit["path"]) for hit in search(request_a, q="NOTES")["hits"]] == [(a_file, [])]
    assert [hit["id"] for hit in search(request_b, q="notes")["hits"]] == [b_file]
    assert search(request_b, q="fixture")["hits"] == [] and search(request_a, q="b notes")["hits"] == []
    assert search(request_a, q="files")["hits"][0]["id"] == a_folder
    found, cursor = [], {}
    while True:
        listing = search(request_a, q="fixture", **cursor)
        for hit in listing["hits"]:
            assert hit["path"] in ([], [{"id": a_folder, "name": "Fixture files"}]), hit
        found.extend(hit["id"] for hit in listing["hits"])
        if not listing["next"]:
            break
        cursor = {"after": listing["next"]}
    assert len(found) == len(set(found)) == fixture_count + 1 and found[-1] == a_folder
    assert search(request_b, q="fixture", after=listing["previous"])["hits"] == []
    # The page takes its query in a POST body so no file-name fragment appears in a URL.
    page = form_a("/search", q="fixture 0007")[0].decode()
    assert "Fixture 0007.txt" in page and "Fixture files" in page and "B notes" not in page
    assert 'role="search"' in page and 'name="q"' in page
    assert "No matches" in form_a("/search", q="no-such-name-here")[0].decode()
    assert "No matches" in form_b("/search", q="fixture")[0].decode()
    assert "Fixture 0007" not in html(request_a, "/search?q=fixture%200007")
    assert "Next page" in form_a("/search", q="fixture")[0].decode()
    assert "Enter part of a file or folder name" in html(request_a, "/search")
    assert 'role="search"' in root_a
    invalid = form_a("/search", 400, q="x" * 121)[0].decode()
    assert "Search for 1 to 120 characters" in invalid and "Request ID" in invalid
    search(request_a, 400, q="x" * 121)
    search(request_a, 400)
    search(request_a, 400, q="fixture", after="broken")

    url = href(root_a, "Fixture files")
    seen = []
    last_page = None
    for _ in range(fixture_count // 50):
        page = html(request_a, url)
        names = re.findall(r"<span>Fixture (\d{4})\.txt</span>", page)
        assert len(names) == 50
        if last_page:
            assert href(page, "Previous page")
        seen.extend(names)
        if "Next page</a>" not in page:
            break
        last_page, url = url, href(page, "Next page")
    assert seen == [f"{i:04d}" for i in range(fixture_count, 0, -1)]
    assert "Next page</a>" not in page
    assert re.findall(r"<span>Fixture (\d{4})\.txt</span>", html(request_a, href(page, "Previous page"))) == [
        f"{i:04d}" for i in range(100, 50, -1)
    ]

    # Use the controls rendered in the same Drive pages members navigate.
    assert f'aria-label="Move A notes.txt" href="/?move={a_file}"' in root_a
    picker = html(request_a, f"/?move={a_file}")
    assert "Move A notes.txt" in picker and "Move here" in picker
    destination = href(picker, "Projects")
    picker = html(request_a, destination)
    assert "Drafts" in picker
    assert f'value="{projects}"' in picker and 'name="folder"' in picker
    form_a(f"/?/move&folder={projects}&move={a_file}", 303, id=a_file, folder=projects)
    assert "A notes.txt" not in html(request_a)
    assert "A notes.txt" in html(request_a, f"/?folder={projects}")
    form_a(f"/?/rename&folder={projects}", id=a_file, name="A renamed.txt")
    assert "A renamed.txt" in html(request_a, f"/?folder={projects}")
    assert storage_a in html(request_a, f"/?folder={projects}")
    form_b(f"/?/move&folder={b_folder}&move={b_file}", 303, id=b_file, folder=b_folder)
    assert "B notes.txt" in html(request_b, f"/?folder={b_folder}")
    assert "B notes.txt" not in html(request_b)
    assert 'data-storage-bytes="456"' in html(request_b, f"/?folder={b_folder}")
    form_b("/?/move", 303, id=b_file, folder="")
    form_a("/?/move", 303, id=a_file, folder="")
    form_a("/?/rename", id=a_file, name="A notes.txt")

    form_a("/?/signOut", 303)
    assert "Open preview" in html(request_a)
    form_a("/?/signIn", 303, previewKey=key_a)
    assert "A notes.txt" in html(request_a) and "B notes.txt" not in html(request_a)
    form_a("/?/signOut", 303)
    form_b("/?/signOut", 303)
    print(f"Library smoke passed: both members isolated, {fixture_count:,} entries paginated, move and rename, name search, storage totals, RUM and request IDs.")


if __name__ == "__main__":
    smoke(sys.argv[1], os.environ["DRIVE_PREVIEW_KEY"], os.environ["DRIVE_PREVIEW_SECOND_KEY"],
          os.getenv("DRIVE_PREVIEW_SHA"), int(os.getenv("DRIVE_LIBRARY_FIXTURE_COUNT", "1000")))
