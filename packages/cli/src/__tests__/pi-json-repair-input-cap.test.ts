/*
FNXC:JsonRepairInputCap 2026-12-08-06:31:
FIX-12a (KB-001) guard: the pnpm patches bound @earendil-works/pi-ai@1.1.0 and
@earendil-works/pi-coding-agent@1.1.0 JSON-stream repair inputs at a 2 MiB char cap with a typed
JsonRepairInputTooLargeError, so a degenerate agent tool-call stream fails fast instead of wedging
the dashboard event loop (2026-11-05 production incident: unbounded whole-buffer repair and
partial-parse work per toolcall_delta pegged the loop at 100% CPU for ~19h wall until an operator
restart). These assertions pin the patch contract: entry-cap throws above the cap, byte-identical
sub-cap behavior (including empty/undefined streaming inputs and the partial-parse fallback
chain), and the same entry cap present in the vendored pi-coding-agent bundle copies. If the pi
packages are ever bumped without re-pinning the patches, the behavioral assertions fail here
first instead of a production incident recurring.
*/
import { describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  JsonRepairInputTooLargeError,
  parseJsonWithRepair,
  parseStreamingJson,
  repairJson,
} from "@earendil-works/pi-ai";

const CAP_CHARS = 2_000_000;

/** A degenerate wedge-shaped input: oversized JSON with an invalid escape, built in-memory. */
const overCapDegenerate = '{"a": ' + "x".repeat(CAP_CHARS - 5); // 6 + n > cap

describe("pi-ai JSON repair input cap (KB-001 pnpm patch)", () => {
  it("parseStreamingJson throws the typed error for over-cap input instead of returning a partial object or {}", () => {
    expect(() => parseStreamingJson(overCapDegenerate)).toThrowError(JsonRepairInputTooLargeError);
    try {
      parseStreamingJson(overCapDegenerate);
      expect.unreachable("over-cap input must throw");
    } catch (error) {
      expect(error).toBeInstanceOf(JsonRepairInputTooLargeError);
      expect(error.name).toBe("JsonRepairInputTooLargeError");
      expect(error.inputLength).toBe(overCapDegenerate.length);
      expect(error.cap).toBe(CAP_CHARS);
      expect(error.message).toContain(String(overCapDegenerate.length));
    }
  });

  it("parseJsonWithRepair and repairJson throw the same typed error for over-cap input", () => {
    expect(() => parseJsonWithRepair(overCapDegenerate)).toThrowError(JsonRepairInputTooLargeError);
    expect(() => repairJson(overCapDegenerate)).toThrowError(JsonRepairInputTooLargeError);
  });

  it("empty and undefined streaming input still returns {} (module-load call sites depend on it)", () => {
    expect(parseStreamingJson("")).toEqual({});
    expect(parseStreamingJson(undefined)).toEqual({});
    expect(parseStreamingJson("   ")).toEqual({});
  });

  it("sub-cap behavior stays byte-identical to upstream 1.1.0", () => {
    // Valid JSON parses directly.
    expect(parseJsonWithRepair('{"x":1}')).toEqual({ x: 1 });
    // Invalid-escape repair: the backslash before an invalid escape char is doubled.
    expect(parseJsonWithRepair('{"path":"/tmp/x","content":"line1\\qline2"}')).toEqual({
      path: "/tmp/x",
      content: "line1\\qline2",
    });
    // The partial-parse fallback chain still salvages incomplete streaming JSON.
    expect(parseStreamingJson('{"k": "val\\u00e9", bad')).toEqual({ k: "valé" });
    expect(parseStreamingJson('{"k":')).toEqual({});
    // repairJson still escapes raw control characters inside strings.
    expect(repairJson('"a\u0001b"')).toBe('"a\\u0001b"');
  });

  it("the cap boundary is exact: an exactly-cap valid payload parses, over-cap throws", () => {
    const exactlyCap = JSON.stringify({ a: "x".repeat(CAP_CHARS - 8) }); // length == 2_000_000
    expect(exactlyCap.length).toBe(CAP_CHARS);
    const parsed = parseJsonWithRepair<{ a: string }>(exactlyCap);
    expect(parsed.a.length).toBe(CAP_CHARS - 8);
    const overCap = JSON.stringify({ a: "x".repeat(CAP_CHARS - 7) }); // length == 2_000_001
    expect(() => parseJsonWithRepair(overCap)).toThrowError(JsonRepairInputTooLargeError);
  });
});

describe("pi-coding-agent vendored bundle copies carry the same entry cap (KB-001 pnpm patch)", () => {
  const resolvePackageRoot = (name: string): string => {
    // The bundle chunks are not exported via the package "exports" map (and its exports carry
    // no require condition, so createRequire cannot resolve it). Resolve the installed patched
    // instance through packages/cli's direct-dependency symlink: this test file lives at
    // packages/cli/src/__tests__/, so the CLI package root is two directories up.
    const cliRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
    return realpathSync(join(cliRoot, "node_modules", ...name.split("/")));
  };

  const bundleChunk = (chunk: string): string =>
    readFileSync(join(resolvePackageRoot("@earendil-works/pi-coding-agent"), "dist", "bundle", "chunks", chunk), "utf8");

  it.each([
    "chunk-TRDNDS6A.js",
    "bedrock-converse-stream.js",
  ])("%s defines the typed cap error and gates every repair entry", (chunk) => {
    const source = bundleChunk(chunk);
    // Typed error class + guard helper are present.
    expect(source).toContain("class JsonRepairInputTooLargeError extends Error");
    expect(source).toContain("function assertJsonRepairInputWithinCap(json)");
    // repairJson / parseJsonWithRepair gate as their first statement...
    expect(source).toContain("function repairJson(json){assertJsonRepairInputWithinCap(json);");
    expect(source).toContain("function parseJsonWithRepair(json){assertJsonRepairInputWithinCap(json);");
    // ...and parseStreamingJson gates AFTER the falsy/empty guard (empty input still returns {}).
    expect(source).toContain('if(!partialJson||partialJson.trim()==="")return{};assertJsonRepairInputWithinCap(partialJson);');
  });
});
