import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { dshClientId, messageClientIdScope } from "./message-client-id.js";

const binding = { userId: "user", accountId: "bot", clientIdGeneration: 1 };

describe("message client_id scope", () => {
  it("keeps the legacy scope until an existing binding successfully logs in again", () => {
    const legacy = { userId: "user", accountId: "bot" };
    const oldId = createHash("sha256").update(JSON.stringify(["user", "bot", "session"])).digest("hex").slice(0, 32);
    expect(messageClientIdScope(legacy, "session")).toBe(oldId);
    expect(messageClientIdScope(legacy, "session")).not.toBe(messageClientIdScope(binding, "session"));
  });
  it("remains stable on restart and changes for each successful rebind, user, bot and protocol session", () => {
    const scope = messageClientIdScope(binding, "session");
    expect(scope).toMatch(/^[a-f0-9]{32}$/u);
    const renewed = { ...binding, clientIdGeneration: 2 };
    expect(messageClientIdScope({ ...binding }, "session")).toBe(scope);
    expect(messageClientIdScope(renewed, "session")).not.toBe(scope);
    expect(messageClientIdScope({ ...binding, userId: "other" }, "session")).not.toBe(scope);
    expect(messageClientIdScope({ ...binding, accountId: "other" }, "session")).not.toBe(scope);
    expect(messageClientIdScope(binding, "other")).not.toBe(scope);
    expect(messageClientIdScope({ userId: " user ", accountId: " bot ", clientIdGeneration: 1 }, " session ")).toBe(scope);
  });

  it("uses unambiguous identity components and rejects incomplete bindings", () => {
    expect(messageClientIdScope({ userId: "a:b", accountId: "c" }, "s"))
      .not.toBe(messageClientIdScope({ userId: "a", accountId: "b:c" }, "s"));
    expect(() => messageClientIdScope(binding, " ")).toThrow();
    expect(() => messageClientIdScope({ ...binding, userId: "" }, "s")).toThrow();
  });

  it("uses the same scoped format for live and history message ids", () => {
    const scope = messageClientIdScope(binding, "session");
    const id = dshClientId("reply", scope);
    expect(id).toBe(`dsh:${scope}:reply`);
    expect(dshClientId("reply", scope)).toBe(id);
    expect(dshClientId("reply")).toBe("dsh:reply");
  });
});
