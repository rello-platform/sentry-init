// The rules one at a time, on made-up data.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSentryOptions,
  cleanBreadcrumb,
  cleanEvent,
  cleanSpan,
  scrubPiiBeforeSend,
} from "../dist/index.js";

const errorWith = (extra) => cleanEvent({ extra });

test("all four hooks are set", () => {
  const options = buildSentryOptions({ repo: "x" });
  assert.equal(options.beforeSend, scrubPiiBeforeSend);
  assert.equal(options.beforeSendTransaction, cleanEvent);
  assert.equal(options.beforeSendSpan, cleanSpan);
  assert.equal(options.beforeBreadcrumb, cleanBreadcrumb);
});

test("request keeps method, address without query, and three headers", () => {
  const out = cleanEvent({
    request: {
      method: "POST",
      url: "https://user:pw@h.test/api/x?key=K#frag",
      headers: {
        "Content-Type": "a/b",
        "content-length": "2",
        "user-agent": "ua",
        authorization: "Bearer K",
        referer: "https://h.test/?k=K",
      },
      cookies: { s: "K" },
      data: "K",
      query_string: "key=K",
      env: { K: "K" },
    },
  });
  assert.deepEqual(out.request, {
    method: "POST",
    url: "https://h.test/api/x",
    headers: { "Content-Type": "a/b", "content-length": "2", "user-agent": "ua" },
  });
});

test("token path parts become [token]; words and templates stay", () => {
  const url = (path) => cleanEvent({ request: { url: `https://h.test${path}` } }).request.url.slice(14);
  assert.equal(url("/c/short"), "/c/[token]");
  assert.equal(url("/d/abc/edit"), "/d/[token]/edit");
  assert.equal(url("/api/auth/verify/x1"), "/api/auth/verify/[token]");
  assert.equal(url("/invite/y"), "/invite/[token]");
  assert.equal(url("/c/[token]"), "/c/[token]");
  assert.equal(url("/c/:id"), "/c/:id");
  assert.equal(url("/s/cm1a2b3c4d5e6f7g8h9i0j1k2"), "/s/[token]");
  assert.equal(url("/s/0123456789abcdef0123456789abcdef"), "/s/[token]");
  assert.equal(url("/s/550e8400-e29b-41d4-a716-446655440000"), "/s/[token]");
  assert.equal(url("/s/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sIg_9"), "/s/[token]");
  assert.equal(url("/blog/how-to-buy-your-first-home-in-2026"), "/blog/how-to-buy-your-first-home-in-2026");
  assert.equal(url("/api/blueprint-assemble/generateNewsletterSections"), "/api/blueprint-assemble/generateNewsletterSections");
  assert.equal(url("/api/lead/jo%40example.com"), "/api/lead/[email]");
});

test("every address is cut, in every place", () => {
  const out = cleanEvent({
    type: "transaction",
    transaction: "GET /c/abc?x=K",
    contexts: {
      trace: {
        data: {
          url: "http://h.test/a?x=K",
          "http.url": "http://h.test/a?x=K",
          "http.target": "/a?x=K",
          "http.query": "x=K",
          "url.query": "?x=K",
          "http.client_ip": "203.0.113.9",
          "http.request.header.authorization": "[Filtered]",
          "http.request.header.x_actor_user_email": "[Filtered]",
          "http.request.header.cookie.session": "[Filtered]",
          "http.request.header.content_type": "a/b",
          "http.response.header.set_cookie": "K",
          "next.span_name": "GET /a?x=K",
        },
      },
      nextjs: { request_path: "/c/abc?x=K" },
    },
    spans: [{ description: "GET /p q?x=K", data: { "url.full": "http://h.test/b#K" } }],
    breadcrumbs: [{ category: "navigation", data: { from: "/a?x=K", to: "/c/abc" } }],
    extra: { note: "failed: https://maps.test/j?address=1&key=K, then (/api/x?k=K)." },
  });
  const sent = JSON.stringify(out);
  assert.ok(!sent.includes("K"), sent);
  assert.ok(!sent.includes("203.0.113.9"));
  assert.equal(out.transaction, "GET /c/[token]");
  assert.equal(out.contexts.nextjs.request_path, "/c/[token]");
  assert.equal(out.spans[0].description, "GET /p q");
  assert.equal(out.breadcrumbs[0].data.to, "/c/[token]");
  assert.equal(out.contexts.trace.data["http.request.header.content_type"], "a/b");
  assert.equal(out.extra.note, "failed: https://maps.test/j, then (/api/x).");
});

test("ordinary requests get the same email, phone and name scrubbing", () => {
  const out = cleanEvent({
    type: "transaction",
    spans: [{ data: { email: "a@b.test", firstName: "Ann", note: "call 801-555-1234 or a@b.test" } }],
  });
  assert.deepEqual(out.spans[0].data, {
    email: "[redacted]",
    firstName: "[redacted]",
    note: "call [phone] or [email]",
  });
});

test("code lines stay, local variables go, code file names keep their path", () => {
  const hashed = "/app/.next/server/chunks/0123456789abcdef0123456789abcdef.js";
  const out = cleanEvent({
    exception: {
      values: [
        {
          type: "Error",
          stacktrace: {
            frames: [
              {
                filename: hashed,
                abs_path: "https://h.test/_next/x.js?dpl=K",
                context_line: 'fetch("/api/x?limit=1") // c/d',
                pre_context: ["/c/abc?x=1"],
                vars: { secretValue: "K" },
              },
            ],
          },
        },
      ],
    },
  });
  const frame = out.exception.values[0].stacktrace.frames[0];
  assert.equal(frame.context_line, 'fetch("/api/x?limit=1") // c/d');
  assert.deepEqual(frame.pre_context, ["/c/abc?x=1"]);
  assert.equal(frame.filename, hashed);
  assert.equal(frame.abs_path, "https://h.test/_next/x.js");
  assert.equal(frame.vars, undefined);
});

test("the app's own objects are not changed", () => {
  const headers = { authorization: "Bearer K", "content-type": "a/b" };
  const breadcrumb = { data: { arguments: [{ headers, email: "a@b.test" }] } };
  const event = { request: { headers, url: "/a?x=K" }, breadcrumbs: [breadcrumb] };
  cleanBreadcrumb(breadcrumb);
  cleanEvent(event);
  assert.equal(headers.authorization, "Bearer K");
  assert.equal(breadcrumb.data.arguments[0].email, "a@b.test");
  assert.equal(event.request.url, "/a?x=K");
});

test("credentials and headers in a breadcrumb argument go", () => {
  const error = new Error("GET https://h.test/a?key=K failed");
  const out = cleanBreadcrumb({
    data: {
      arguments: [{ authorization: "Bearer K", "x-api-key": "K", cookie: "K", headers: { authorization: "K" } }, error],
    },
  });
  assert.ok(!JSON.stringify(out).includes("K"), JSON.stringify(out));
  assert.equal(out.data.arguments[1].message, "GET https://h.test/a failed");
});

test("the SDK's working data is kept as it is, its transaction name cleaned", () => {
  const scope = { name: "keep" };
  const out = cleanEvent({
    type: "transaction",
    sdkProcessingMetadata: {
      capturedSpanScope: scope,
      dynamicSamplingContext: { trace_id: "t", transaction: "GET /c/abc?x=K" },
    },
  });
  assert.equal(out.sdkProcessingMetadata.capturedSpanScope, scope);
  assert.equal(scope.name, "keep");
  assert.equal(out.sdkProcessingMetadata.dynamicSamplingContext.transaction, "GET /c/[token]");
});

test("circular and very deep values are not sent as they are", () => {
  const loop = { a: "K?x=1" };
  loop.self = loop;
  let deep = { authorization: "Bearer K" };
  for (let i = 0; i < 30; i++) deep = { deep };
  const out = errorWith({ loop, deep });
  assert.equal(out.extra.loop.self, "[circular]");
  assert.ok(!JSON.stringify(out).includes("Bearer"));
});

test("if the cleaning fails, nothing is sent", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const bad = {
    get secret() {
      throw new Error("someone@example.com");
    },
  };
  assert.equal(errorWith(bad), null);
  assert.equal(cleanEvent({ type: "transaction", spans: [bad] }), null);
  assert.equal(cleanBreadcrumb({ data: bad }), null);
  const span = cleanSpan({ span_id: "s", trace_id: "t", data: bad });
  assert.deepEqual(span.data, {});
  assert.equal(span.span_id, "s");
  assert.ok(warn.mock.calls.length >= 4);
  assert.ok(!JSON.stringify(warn.mock.calls.map((c) => c.arguments)).includes("someone"));
});
