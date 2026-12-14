import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveDisplayVersion, APP_CONFIG } from "../../src/shared/constants/appConfig.ts";

describe("AZOX display build version", () => {
  it("uses the build tag version when provided", () => {
    assert.equal(resolveDisplayVersion("3.8.54-azox.3", "3.8.54"), "3.8.54-azox.3");
    assert.equal(resolveDisplayVersion(" v3.8.54-azox.3 ", "3.8.54"), "3.8.54-azox.3");
  });

  it("falls back to package.json version when empty or missing", () => {
    assert.equal(resolveDisplayVersion("", "3.8.54"), "3.8.54");
    assert.equal(resolveDisplayVersion("  ", "3.8.54"), "3.8.54");
    assert.equal(resolveDisplayVersion(undefined, "3.8.54"), "3.8.54");
  });

  it("keeps APP_CONFIG.version as the upstream package.json version", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.equal(APP_CONFIG.version, pkg.version);
  });

  it("sidebar renders the display version", () => {
    const src = readFileSync("src/shared/components/Sidebar.tsx", "utf8");
    assert.match(src, /v\{APP_CONFIG\.displayVersion\}/);
    assert.doesNotMatch(src, /v\{APP_CONFIG\.version\}/);
  });
});
