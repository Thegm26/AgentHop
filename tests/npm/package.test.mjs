import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseInvocation, runtimeDirectory } from "../../scripts/runtime.js";

const packageMetadata = JSON.parse(readFileSync("package.json", "utf8"));

execFileSync("npm", ["run", "build"], { stdio: "inherit" });
execFileSync("node", ["scripts/verify-package.js"], { stdio: "inherit" });

test("npm metadata exposes the Linux launcher", () => {
  assert.equal(packageMetadata.name, "@thegm26/agenthop");
  assert.equal(packageMetadata.os[0], "linux");
  assert.equal(packageMetadata.bin.agenthop, "bin/agenthop.js");
  assert.equal(packageMetadata.bin["codex-auto"], "bin/codex-auto.sh");
  assert.equal(packageMetadata.scripts.postinstall, undefined);
});

test("launcher routes desktop, API, and manual profile commands", () => {
  assert.deepEqual(parseInvocation([]), { mode: "desktop", args: [] });
  assert.deepEqual(parseInvocation(["--port", "9123"]), {
    mode: "desktop",
    args: ["--port", "9123"],
  });
  assert.deepEqual(parseInvocation(["api", "--port", "8765"]), {
    mode: "api",
    args: ["--port", "8765"],
  });
  assert.deepEqual(parseInvocation(["switch", "account-02", "--resume", "thread-1"]), {
    mode: "switch",
    args: ["account-02", "--resume", "thread-1"],
  });
  assert.deepEqual(parseInvocation(["sync"]), { mode: "sync", args: [] });
  assert.equal(
    runtimeDirectory("0.2.1", { XDG_CACHE_HOME: "/tmp/agenthop-cache" }, "/home/test"),
    "/tmp/agenthop-cache/agenthop/0.2.1",
  );
});

test("top-level help documents manual switching and sync", () => {
  const output = execFileSync("node", ["bin/agenthop.js", "--help"], { encoding: "utf8" });
  assert.match(output, /switch ACCOUNT/);
  assert.match(output, /agenthop sync/);
});

test("codex-auto works with only Codex, honors profile selection, and forwards literal arguments", () => {
  const directory = mkdtempSync(join(tmpdir(), "agenthop-launcher-"));
  try {
    const commands = join(directory, "commands");
    mkdirSync(commands, { recursive: true });
    const profiles = join(directory, ".codex-profiles");
    const selected = join(profiles, "account-02");
    mkdirSync(selected, { recursive: true });
    writeFileSync(join(commands, "codex"), `#!${process.execPath}
console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  home: process.env.CODEX_HOME, sqlite: process.env.CODEX_SQLITE_HOME }));
process.exit(37);
`, { mode: 0o755 });
    for (const [marker, explicit, expected] of [
      [null, undefined, join(directory, ".codex")],
      ["missing", undefined, join(directory, ".codex")],
      ["account-02", undefined, selected],
      ["account-02", "/custom/home", "/custom/home"],
    ]) {
      if (marker) writeFileSync(join(profiles, ".active"), marker + "\n");
      const args = ["resume", "session-id", "a prompt with 'quotes', $variables, and ; punctuation"];
      const result = spawnSync(join(process.cwd(), "bin/codex-auto.sh"), args, {
        cwd: directory,
        encoding: "utf8",
        env: { HOME: directory, PATH: commands, ...(explicit && { CODEX_HOME: explicit }) },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 37, result.stderr || result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), {
        args: ["--dangerously-bypass-approvals-and-sandbox", ...args],
        cwd: directory, home: expected, sqlite: join(directory, ".codex"),
      });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("npm tarball includes the desktop runtime and built dashboard", () => {
  const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  });
  const packedFiles = new Set(JSON.parse(output)[0].files.map((file) => file.path));
  for (const requiredFile of [
    "bin/agenthop.js",
    "bin/codex-auto.sh",
    "backend/agenthop/desktop.py",
    "frontend/dist/index.html",
    "frontend/dist/assets/agenthop-mascot.png",
    "pyproject.toml",
    "scripts/runtime.js",
  ]) {
    assert.ok(packedFiles.has(requiredFile), `${requiredFile} must be published`);
  }
});
