// node scenario.mjs <sdk package> <collector port>
// Made-up requests in and out of a real @sentry/node, reporting to a collector on
// this machine. The marks are read from a file so that none of them is written in
// the lines of code Sentry sends around an error.
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";

const [, , sdk, port] = process.argv;
const m = JSON.parse(readFileSync(new URL("./marks.json", import.meta.url), "utf8"));
if (port !== "none") process.env.SENTRY_DSN = `http://abc@127.0.0.1:${port}/1`;
else delete process.env.SENTRY_DSN;
process.env.SENTRY_ENVIRONMENT = "staging";

// require, as the built apps load it.
const Sentry = createRequire(import.meta.url)(sdk);
const { initSentry } = await import("../dist/index.js");
initSentry(Sentry, { repo: "measure" });

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const otherPort = await listen(http.createServer((q, s) => s.end("ok")));
const appPort = await listen(
  http.createServer(async (q, s) => {
    let body = "";
    for await (const chunk of q) body += chunk;
    if (q.url.includes("out")) {
      await fetch(`http://127.0.0.1:${otherPort}/x?key=${m.outQueryKey}`, {
        headers: { authorization: `Bearer ${m.outBearer}`, "x-api-key": m.outApiKey },
      }).then((r) => r.text());
    }
    if (q.url.includes("boom")) {
      console.error(`upstream failed: https://maps.example.test/a?key=${m.outQueryKey}`, {
        headers: q.headers,
      });
      Sentry.captureException(new Error("boom"));
    }
    s.end("ok");
  }),
);
await new Promise((r) => setTimeout(r, 200));

const hit = (path) =>
  new Promise((resolve) => {
    const req = http.request(
      `http://127.0.0.1:${appPort}${path}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${m.inBearer}`,
          "x-api-key": m.inApiKey,
          "x-webhook-secret": m.inWebhookSecret,
          cookie: `session=${m.inCookie}`,
          "x-actor-user-email": m.inEmail,
          "content-type": "application/json",
        },
      },
      (res) => {
        res.resume();
        res.on("end", resolve);
      },
    );
    req.end(JSON.stringify({ note: m.inBody }));
  });

await hit(`/api/plain?token=${m.inQuery}`);
await hit(`/api/out?token=${m.inQuery}`);
await hit(`/api/boom?token=${m.inQuery}`);
await Sentry.flush(3000);
await new Promise((r) => setTimeout(r, 500));
process.exit(0);
