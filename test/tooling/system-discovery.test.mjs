import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

test("runtime system registration imports systems while excluding colocated tests", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    server: {
      middlewareMode: true,
      hmr: false,
      watch: null,
      preTransformRequests: false,
    },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const transformed = await server.transformRequest(
      "/engine/systems/index.ts"
    );
    assert.ok(transformed);
    assert.match(transformed.code, /core\/Health\.ts/);
    assert.match(transformed.code, /render\/runner-add\.ts/);
    assert.doesNotMatch(transformed.code, /\.test\.ts|\.spec\.ts/);
  } finally {
    await server.close();
  }
});
