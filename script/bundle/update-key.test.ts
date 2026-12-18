import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { requireUpdatePublicKey } from "./update-key";

const ROOT = resolve(import.meta.dir, "..", "..");
const DEV_KEY = readFileSync(resolve(ROOT, "script/release-local/fixtures/dev-public-key.b64"), "utf8").trim();

describe("requireUpdatePublicKey", () => {
  test("requires explicit non-fixture release public key", () => {
    expect(() => requireUpdatePublicKey(ROOT, {})).toThrow(/STEER_UPDATE_PUBLIC_KEY_B64 is required/);
    expect(() => requireUpdatePublicKey(ROOT, { STEER_UPDATE_PUBLIC_KEY_B64: "not-base64" })).toThrow(/base64-encoded/);
    expect(() => requireUpdatePublicKey(ROOT, { STEER_UPDATE_PUBLIC_KEY_B64: DEV_KEY })).toThrow(/dev fixture public key/);
    const releaseKey = "A".repeat(43) + "=";
    expect(requireUpdatePublicKey(ROOT, { STEER_UPDATE_PUBLIC_KEY_B64: ` ${releaseKey} ` })).toBe(releaseKey);
  });
});
