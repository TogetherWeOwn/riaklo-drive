"""Verify public support pages on a local Worker or an isolated test site."""
import json
import re
import sys
import urllib.parse

from smoke import browser


def prove(base, revision=None):
    _, request, form = browser(base)
    if revision:
        health, _ = request("/health")
        assert json.loads(health)["revision"] == revision

    links = (
        b'href="/support"',
        b'href="/support/export"',
        b'href="/support/report',
        b'href="/support/contact"',
    )
    for path in ("/", "/support", "/support/export", "/support/contact", "/support/report"):
        page, _ = request(path, html=True)
        footer = page.split(b"<footer", 1)[1]
        assert all(link in footer for link in links), path

    export, _ = request("/support/export", html=True)
    assert b"Download export manifest" in export and b"<code>next</code>" in export
    assert b"15 minutes" in export and b"30 days" in export

    def follow_error(page, headers):
        assert all(link in page for link in links)
        request_id = headers["x-request-id"].encode()
        assert b">" + request_id + b"</code>" in page
        report_url = re.search(rb'href="(/support/report\?requestId=[^"]+)"', page)[1]
        assert report_url.endswith(b"=" + request_id)
        report, _ = request(report_url.decode(), html=True)
        assert re.search(rb'name="reportedRequestId"[^>]+value="' + request_id + rb'"', report)
        return request_id.decode(), report

    request_id, report = follow_error(*request("/support/unknown", 404, html=True))
    follow_error(*request("/data", 401, html=True))
    follow_error(*request(
        "/support/contact", 403, method="POST", body=b"message=ignored", html=True,
        content="application/x-www-form-urlencoded", origin="https://invalid.example",
    ))
    share_error, share_headers = request(
        "/share/synthetic?/report", 403, method="POST", body=b"reason=other", html=True,
        content="application/x-www-form-urlencoded", origin="https://invalid.example",
    )
    assert b"Report could not be submitted" in share_error
    assert "noindex" in share_headers["X-Robots-Tag"] and "no-store" in share_headers["Cache-Control"]
    follow_error(share_error, share_headers)
    invalid, _ = request("/support/report?requestId=invalid", html=True)
    assert re.search(rb'name="reportedRequestId"[^>]+value=""', invalid)

    def submission_id(page):
        return re.search(rb'name="submissionId" value="([a-f\d-]{36})"', page)[1].decode()

    report_id = submission_id(report)
    sent, report_headers = form("/support/report", submissionId=report_id,
                                reportedRequestId=request_id, message="Synthetic problem report.")
    assert b"Your message was saved." in sent

    contact, _ = request("/support/contact", html=True)
    contact_id = submission_id(contact)
    bad, _ = form("/support/contact", 400, submissionId=contact_id, message="   ")
    assert b"Enter a message" in bad
    bad, _ = form("/support/contact", 400, submissionId=contact_id,
                  reportedRequestId="invalid", message="Synthetic invalid report.")
    assert b"Enter the request ID shown with the error" in bad
    form("/support/contact", 413, submissionId=contact_id, message="x" * (33 * 1024))

    fields = dict(submissionId=contact_id, replyEmail="synthetic@example.test",
                  message="Synthetic support question.")
    sent, contact_headers = form("/support/contact", **fields)
    assert b"Your message was saved." in sent
    form("/support/contact", **fields)
    return {"reportId": report_id, "reportedRequestId": request_id, "reportRequestId": report_headers["x-request-id"],
            "contactId": contact_id, "contactRequestId": contact_headers["x-request-id"]}


if __name__ == "__main__":
    print(json.dumps(prove(*sys.argv[1:])))
