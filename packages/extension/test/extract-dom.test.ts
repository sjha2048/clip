import { describe, expect, test } from "bun:test";
import { parsePage } from "../lib/extract";
import { collectFixture } from "./dom-fixture";

describe("live page fixtures", () => {
  test("Notion reads the page when an empty peek renderer is present", () => {
    const html = `<!doctype html>
<html>
  <head><title>Plan</title></head>
  <body>
    <div class="notion-peek-renderer"></div>
    <main class="notion-frame">
      <div class="notion-page-content">
        <div class="notion-selectable notion-header-block" data-block-id="aaaaaaaa-2222-3333-4444-555555555555">
          <div data-content-editable-leaf="true">Goals</div>
        </div>
        <div class="notion-selectable notion-text-block" data-block-id="bbbbbbbb-2222-3333-4444-555555555555">
          <div data-content-editable-leaf="true">Ship it</div>
        </div>
      </div>
    </main>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://acme.notion.site/Plan-0123456789abcdef0123456789abcdef"),
    );
    expect(capture.structured?.sections).toEqual([
      { id: "aaaaaaaa222233334444555555555555", heading: "Goals", text: "Ship it" },
    ]);
    expect(capture.coverage).toBe("partial");
  });

  test("Jira Cloud reads summary, status, criteria and comment author", () => {
    const html = `<!doctype html>
<html>
  <head><title>[OPS-12] Fix login - Jira</title></head>
  <body id="jira">
    <main>
      <a data-testid="issue.views.issue-base.foundation.breadcrumbs.current-issue.item" href="/browse/OPS-12">OPS-12</a>
      <h1 data-testid="work.item.summary.heading">Fix login</h1>
      <button data-testid="issue.fields.status.common.ui.status-lozenge.2">In Progress</button>
      <div data-testid="issue.views.field.rich-text.description">
        <div class="ak-renderer-document">
          <p>Users cannot log in.</p>
          <h2>Acceptance criteria</h2>
          <ul>
            <li>SSO works</li>
            <li>Errors are shown</li>
          </ul>
        </div>
      </div>
      <div data-testid="issue.activity.comments-list">
        <span data-testid="comment-base-item-101">
          <div data-testid="issue-comment-base.ui.comment.ak-comment.101">
            <div data-testid="issue-comment-base.ui.comment.ak-comment.101-header"><h3>Ana</h3></div>
            <div data-testid="issue-comment-base.ui.comment.ak-comment.101-body">
              <div class="ak-renderer-document">On it</div>
            </div>
          </div>
        </span>
      </div>
    </main>
  </body>
</html>`;
    const raw = collectFixture(html, "https://acme.atlassian.net/browse/OPS-12");
    const capture = parsePage(raw);
    expect(raw.issue).toMatchObject({ key: "OPS-12", summary: "Fix login", status: "In Progress" });
    expect(capture.structured).toMatchObject({
      status: "In Progress",
      description: "Users cannot log in.\n\nAcceptance criteria\n\nSSO works\n\nErrors are shown",
      acceptanceCriteria: ["SSO works", "Errors are shown"],
      comments: [{ id: "101", author: "Ana", text: "On it" }],
    });
  });

  test("Jira Server reads status and a non-link comment author", () => {
    const html = `<!doctype html>
<html>
  <head><title>[OPS-1] Closed issue - Jira</title></head>
  <body id="jira">
    <main>
      <a id="key-val" data-issue-key="OPS-1" href="/browse/OPS-1">OPS-1</a>
      <h1 id="summary-val">Closed issue</h1>
      <a id="opsbar-transitions_more">Closed</a>
      <div id="description-val"><div class="ak-renderer-document">Body text</div></div>
      <div class="activity-comment" id="comment-55">
        <div class="action-details"><span class="user-hover">peter</span> added a comment</div>
        <div class="action-body">Hello</div>
      </div>
    </main>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://jira.atlassian.com/browse/OPS-1"),
    );
    expect(capture.structured).toMatchObject({
      status: "Closed",
      comments: [{ id: "55", author: "peter", text: "Hello" }],
    });
  });

  test("Confluence reads modern comments once with clean authors and the page version", () => {
    const html = `<!doctype html>
<html>
  <head>
    <title>Design - Confluence</title>
    <script>window.__sE("relay", {"content":{"nodes":[{"id":"12345","status":"current","type":"page","title":"Design","version":{"number":7}}]}});</script>
  </head>
  <body>
    <main>
      <h2 id="Goals-Goals">Goals</h2>
      <p>Use a cache</p>
    </main>
    <div data-comment-id="1001" role="article">
      <div data-testid="comment-author"><a href="/people/ana">Ana</a><span>Oct 1</span></div>
      <div class="ak-renderer-document">Why?</div>
    </div>
    <div data-comment-id="1001" role="article">
      <div data-testid="comment-author"><a href="/people/ana">Ana</a><span>Oct 1</span></div>
      <div class="ak-renderer-document">Why?</div>
    </div>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://acme.atlassian.net/wiki/spaces/ENG/pages/12345/Design"),
    );
    expect(capture.revision).toBe("7");
    expect(capture.structured).toEqual({
      sections: [{ id: "Goals-Goals", heading: "Goals", text: "Use a cache" }],
      comments: [{ id: "1001", author: "Ana", text: "Why?" }],
    });
  });

  test("GitHub reads check runs from collapsed checks", () => {
    const html = `<!doctype html>
<html>
  <head><title>Fix null · Pull Request #7 · acme/web</title></head>
  <body>
    <main>
      <details class="checks-list-item">
        <summary class="checks-list-item"><a href="/acme/web/actions/runs/1"><span>Lint</span></a></summary>
        <div class="checks-list-item">
          <div class="checks-list-item-name">lint</div>
          <svg class="octicon octicon-check color-fg-success"></svg>
        </div>
        <div class="checks-list-item">
          <div class="checks-list-item-name">build</div>
          <svg class="octicon octicon-x"></svg>
        </div>
      </details>
    </main>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://github.com/acme/web/pull/7/checks"),
    );
    expect(capture.structured?.checks).toEqual([
      { name: "lint", status: "success" },
      { name: "build", status: "failure" },
    ]);
  });

  test("GitHub reads commit rows in both timeline item forms", () => {
    const first = "1".repeat(40);
    const second = "2".repeat(40);
    const html = `<!doctype html>
<html>
  <head><title>Fix null · Pull Request #7 · acme/web</title></head>
  <body>
    <main>
      <div class="TimelineItem"><a href="/acme/web/pull/7/commits/${first}">First commit</a></div>
      <div class="TimelineItem TimelineItem--condensed">
        <a href="/acme/web/pull/7/commits/${second}">Second commit</a>
      </div>
      <div class="TimelineItem"><a href="/acme/web/commit/${"3".repeat(40)}">merged</a></div>
    </main>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://github.com/acme/web/pull/7"),
    );
    expect(capture.structured?.commits).toEqual([
      { sha: first, message: "First commit" },
      { sha: second, message: "Second commit" },
    ]);
  });

  test("GitHub reads an Actions run head commit", () => {
    const sha = "b".repeat(40);
    const html = `<!doctype html>
<html>
  <head><title>Build · acme/web@abc1234 · GitHub</title></head>
  <body>
    <main>
      <h1>Build</h1>
      <a href="/acme/web/commit/${sha}">abc1234</a>
    </main>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://github.com/acme/web/actions/runs/123"),
    );
    expect(capture.revision).toBe(sha);
  });

  test("GitHub reads the PR head SHA from embedded data", () => {
    const sha = "a".repeat(40);
    const html = `<!doctype html>
<html>
  <head>
    <title>Fix null · Pull Request #7 · acme/web</title>
    <script type="application/json" data-target="react-app.embeddedData">{"payload":{"headSha":"${sha}"}}</script>
  </head>
  <body><main><h1>Fix null</h1></main></body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://github.com/acme/web/pull/7"),
    );
    expect(capture.revision).toBe(sha);
  });

  test("GitHub reads automated review comments", () => {
    const html = `<!doctype html>
<html>
  <head><title>Fix null · Pull Request #7 · acme/web</title></head>
  <body>
    <main>
      <div id="discussion_r101">
        <span data-testid="avatar-name">Review bot</span>
        <span class="markdown-body">Check this</span>
      </div>
      <div id="r102" class="review-comment timeline-comment-group">
        <a class="author Link--primary">Bo</a>
        <div class="comment-body markdown-body">Fixed</div>
      </div>
    </main>
  </body>
</html>`;
    const capture = parsePage(
      collectFixture(html, "https://github.com/acme/web/pull/7/files"),
    );
    expect(capture.structured?.reviewComments).toEqual([
      { id: "101", author: "Review bot", text: "Check this" },
      { id: "102", author: "Bo", text: "Fixed" },
    ]);
  });
});
