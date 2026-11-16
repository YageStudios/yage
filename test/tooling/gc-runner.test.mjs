import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const engine = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(
  readFileSync(resolve(engine, "package.json"), "utf8")
);
test(
  "packaged GC runner discovers colocated consumer tests, rejects garbage and fails empty selection",
  { timeout: 60000 },
  () => {
    const root = mkdtempSync(join(tmpdir(), "yage-gc-consumer-"));
    try {
      mkdirSync(join(root, "node_modules"));
      symlinkSync(engine, join(root, "node_modules/yage"));
      symlinkSync(
        resolve(engine, "node_modules/vitest"),
        join(root, "node_modules/vitest")
      );
      mkdirSync(join(root, "src/systems"), { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        '{"name":"gc-consumer","type":"module"}'
      );
      // The runner must preserve project transforms/aliases while excluding shared setup mocks.
      writeFileSync(
        join(root, "vite.config.mjs"),
        `export default { resolve: { conditions: ["yage-source"] }, ssr: { noExternal: ["yage"], resolve: { conditions: ["yage-source"], externalConditions: ["yage-source"] } }, test: { server: { deps: { inline: ["yage"] } }, setupFiles: ["./mock-setup.ts"] } };`
      );
      writeFileSync(
        join(root, "mock-setup.ts"),
        'throw new Error("Mock setup must not hide real allocations");'
      );
      writeFileSync(
        join(root, "src/systems/Buffered.gc.test.ts"),
        `
      import { it, expect } from "vitest";
      import { expectZeroGC } from "yage/testing/gc";
      it("updates actual storage", async () => {
        const out = new Int32Array(1);
        await expectZeroGC(() => { out[0]++; });
        expect(out[0]).toBe(15000);
      });
    `
      );
      writeFileSync(
        join(root, "src/systems/Allocating.gc.test.ts"),
        `
      import { it } from "vitest";
      import { expectZeroGC } from "yage/testing/gc";
      const held = [];
      it("rejects allocating frames", async () => {
        await expectZeroGC(function badSystem() { held.push(new Array(128).fill(1)); });
      });
    `
      );
      const run = (path) =>
        spawnSync(
          process.execPath,
          [resolve(engine, manifest.bin["yage-test-gc"]), path],
          { cwd: root, encoding: "utf8", timeout: 20000 }
        );
      const help = run("--help");
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /Usage: yage-test-gc/);
      const good = run("Buffered.gc.test.ts");
      assert.equal(good.status, 0, JSON.stringify(good));
      assert.match(good.stdout, /mid-tier/);
      const bad = run("Allocating.gc.test.ts");
      assert.equal(bad.status, 1, bad.stdout + bad.stderr);
      assert.match(bad.stdout + bad.stderr, /sampled bytes over 10000 frames/);
      assert.match(bad.stdout + bad.stderr, /badSystem/);
      const missing = run("Missing.gc.test.ts");
      assert.equal(missing.status, 1, missing.stdout + missing.stderr);
      assert.match(missing.stdout + missing.stderr, /No test files found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
