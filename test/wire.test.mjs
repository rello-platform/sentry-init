// What really goes over the wire, on both SDK versions the apps run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const marks = Object.values(JSON.parse(readFileSync(new URL("./marks.json", import.meta.url))));
const scenario = fileURLToPath(new URL("./scenario.mjs", import.meta.url));

async function collect(sdk, { dsn = true } = {}) {
  const envelopes = [];
  const sink = http.createServer((q, s) => {
    const chunks = [];
    q.on("data", (c) => chunks.push(c));
    q.on("end", () => {
      let body = Buffer.concat(chunks);
      if (q.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      envelopes.push(body.toString());
      s.end("{}");
    });
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  const env = { ...process.env };
  delete env.SENTRY_DSN;
  const child = spawn(
    process.execPath,
    [scenario, sdk, dsn ? String(sink.address().port) : "none"],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const code = await new Promise((r) => child.on("close", r));
  sink.close();
  assert.equal(code, 0, stderr);
  const items = [];
  for (const envelope of envelopes) {
    const lines = envelope.split("\n").filter(Boolean);
    for (let i = 1; i + 1 < lines.length; i += 2) {
      items.push({ type: JSON.parse(lines[i]).type, body: JSON.parse(lines[i + 1]) });
    }
  }
  return { wire: envelopes.join("\n"), envelopes, items };
}

for (const sdk of ["sentry-node-1055", "sentry-node-1056"]) {
  test(`${sdk}: no key, cookie, address or query string goes out`, async () => {
    const { wire, items } = await collect(sdk);
    assert.deepEqual(
      marks.filter((mark) => wire.includes(mark)),
      [],
      "marks found on the wire",
    );

    // Control: what must still arrive.
    const event = items.find((i) => i.type === "event")?.body;
    assert.ok(event, "the error arrives");
    assert.equal(event.exception.values[0].type, "Error");
    assert.equal(event.exception.values[0].value, "boom");
    const frames = event.exception.values[0].stacktrace.frames;
    assert.ok(frames.some((f) => f.context_line?.includes("captureException")), "code lines stay");
    assert.ok(frames.every((f) => !("vars" in f)));
    assert.equal(event.tags.repo, "measure");
    assert.equal(event.transaction, "POST /api/boom");
    assert.match(event.request.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/boom$/);
    assert.deepEqual(Object.keys(event.request.headers).sort(), ["content-length", "content-type"]);
    const breadcrumb = event.breadcrumbs.find(
      (b) => b.category === "console" && b.message.startsWith("upstream failed"),
    );
    assert.match(breadcrumb.message, /maps\.example\.test\/a(?!\?)/);

    const plain = items.find(
      (i) => i.type === "transaction" && i.body.transaction === "POST /api/plain",
    )?.body;
    assert.ok(plain, "the ordinary request arrives");
    assert.equal(plain.contexts.trace.data["http.response.status_code"], 200);
    assert.equal(plain.tags.repo, "measure");
    assert.match(plain.request.url, /\/api\/plain$/);

    const out = items.find(
      (i) => i.type === "transaction" && i.body.transaction === "POST /api/out",
    )?.body;
    const span = out.spans.find((s) => s.op === "http.client");
    assert.match(span.description, /^GET http:\/\/127\.0\.0\.1:\d+\/x$/);
    assert.match(span.data["url.full"], /\/x$/);
    assert.equal(span.data["url.path"], "/x");
  });

  test(`${sdk}: with no SENTRY_DSN nothing goes`, async () => {
    const { envelopes } = await collect(sdk, { dsn: false });
    assert.equal(envelopes.length, 0);
  });
}
