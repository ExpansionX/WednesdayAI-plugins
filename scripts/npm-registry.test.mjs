import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as registry from "./npm-registry.mjs";

const { fetchPublishedVersion } = registry;

const servers = [];
after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

async function registryReturning(status) {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" }).end("{}");
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fetchWithStatus(status) {
  const url = await registryReturning(status);
  const previous = process.env.NPM_REGISTRY_URL;
  process.env.NPM_REGISTRY_URL = url;
  try {
    return await fetchPublishedVersion({ name: "@wednesdayai/alpha", version: "1.0.0" });
  } finally {
    if (previous === undefined) delete process.env.NPM_REGISTRY_URL;
    else process.env.NPM_REGISTRY_URL = previous;
  }
}

describe("fetchPublishedVersion error classification", () => {
  for (const status of [429, 500, 503]) {
    it(`treats ${status} as retryable`, async () => {
      const result = await fetchWithStatus(status);
      assert.equal(result.ok, false);
      assert.equal(result.retryable, true);
    });
  }

  for (const status of [401, 403]) {
    it(`treats ${status} as not retryable`, async () => {
      const result = await fetchWithStatus(status);
      assert.equal(result.ok, false);
      assert.equal(result.retryable, false);
    });
  }

  it("keeps the status in the error message", async () => {
    const result = await fetchWithStatus(503);
    assert.equal(result.error, "registry fetch failed (503)");
  });

  it("treats 404 as not yet published and retryable", async () => {
    const result = await fetchWithStatus(404);
    assert.equal(result.retryable, true);
    assert.match(result.error, /is not published/);
  });
});

describe("isRetryableStatus", () => {
  it("retries 429 and 5xx only", () => {
    assert.equal(registry.isRetryableStatus(429), true);
    assert.equal(registry.isRetryableStatus(500), true);
    assert.equal(registry.isRetryableStatus(599), true);
    assert.equal(registry.isRetryableStatus(400), false);
    assert.equal(registry.isRetryableStatus(401), false);
    assert.equal(registry.isRetryableStatus(403), false);
    assert.equal(registry.isRetryableStatus(404), false);
  });
});

async function fetchFrom(handler, timeoutMs) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env.NPM_REGISTRY_URL;
  process.env.NPM_REGISTRY_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fetchPublishedVersion({
      name: "@wednesdayai/alpha",
      version: "1.0.0",
      timeoutMs,
    });
  } finally {
    if (previous === undefined) delete process.env.NPM_REGISTRY_URL;
    else process.env.NPM_REGISTRY_URL = previous;
  }
}

describe("fetchPublishedVersion body read", () => {
  it("treats a body that times out after the headers as retryable", async () => {
    const result = await fetchFrom((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write("{");
    }, 200);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
  });

  it("keeps malformed JSON permanent", async () => {
    const result = await fetchFrom((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end("not json");
    });
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
  });
});
