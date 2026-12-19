import { describe, expect, it } from "vitest";
import { redactText, redactValue, resolveBoundedWindow } from "../src/core/redact.js";

describe("redactText & redactValue", () => {
  it("redacts JWTs, Bearer/ApiKey/Basic tokens, passwords, and private keys", () => {
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789";
    const sample = `Failed call Authorization: Bearer superSecretToken12345 jwt=${fakeJwt} password=MyPass!1 {"api_key":"secret_key_99"}`;
    const redacted = redactText(sample);
    expect(redacted).not.toContain("superSecretToken12345");
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain("MyPass!1");
    expect(redacted).not.toContain("secret_key_99");
    expect(redacted).toContain("[REDACTED_JWT]");
    expect(redacted).toContain("Bearer [REDACTED_TOKEN]");
    expect(redacted).toContain("password=[REDACTED]");
    expect(redacted).toContain('"api_key":"[REDACTED]"');
  });

  it("redacts sensitive object keys recursively", () => {
    const obj = redactValue({
      user: "alice",
      client_secret: "shh",
      headers: { authorization: "Bearer abcdef1234567890" },
    }) as Record<string, unknown>;
    expect(obj.user).toBe("alice");
    expect(obj.client_secret).toBe("[REDACTED]");
    expect((obj.headers as Record<string, unknown>).authorization).toBe("[REDACTED]");
  });
});

describe("resolveBoundedWindow", () => {
  const fixedNow = Date.parse("2026-05-10T12:00:00Z");

  it("defaults to bounded window ending at now and accepts valid spans", () => {
    const def = resolveBoundedWindow(undefined, undefined, 48, fixedNow);
    expect(def.endUtc).toBe("2026-05-10T12:00:00.000Z");
    expect(def.startUtc).toBe("2026-05-09T12:00:00.000Z");
    expect(def.durationHours).toBe(24);

    const exact = resolveBoundedWindow("2026-05-09T00:00:00Z", "2026-05-10T12:00:00Z", 48, fixedNow);
    expect(exact.durationHours).toBe(36);
  });

  it("rejects inverted or oversized time windows", () => {
    expect(() => resolveBoundedWindow("2026-05-01T00:00:00Z", "2026-05-10T00:00:00Z", 48, fixedNow)).toThrow(/exceeds/i);
    expect(() => resolveBoundedWindow("2026-05-10T12:00:00Z", "2026-05-09T12:00:00Z", 48, fixedNow)).toThrow(/must be before/i);
    expect(() => resolveBoundedWindow("not-a-date", "2026-05-10T12:00:00Z", 48, fixedNow)).toThrow(/Invalid ISO-8601/i);
  });
});
