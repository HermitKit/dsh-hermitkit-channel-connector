import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildImportHistoryMsgsRequest, type ImportHistoryMessage } from "@hermitkit/hermitkit-channel-sdk";
import { runHistorySyncDebug, toCurl } from "./history-sync-debug.js";

function message(clientId: string, time: number, type = 1, text = "hi"): ImportHistoryMessage {
  return { client_id: clientId, message_type: type, create_time_ms: time, item_list: [{ type: 1, text_item: { text } }] };
}

function history(count: number): ImportHistoryMessage[] {
  return Array.from({ length: count }, (_, index) => message(`dsh:m${String(index).padStart(4, "0")}`, 1_000 + index, index % 2 === 0 ? 1 : 2));
}

describe("runHistorySyncDebug", () => {
  it("uploads sorted history in batches and reports counts", async () => {
    const uploaded: string[][] = [];
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => [...history(150)].reverse(),
      upload: async (batch) => {
        uploaded.push(batch.map((item) => item.client_id));
        return 0;
      },
    });

    expect(result.success).toBe(true);
    expect(result.exported).toBe(150);
    expect(result.userMessages).toBe(75);
    expect(result.botMessages).toBe(75);
    expect(uploaded.map((batch) => batch.length)).toEqual([40, 40, 40, 30]);
    expect(uploaded[0][0]).toBe("dsh:m0000");
    expect(result.batches.map((batch) => [batch.firstClientId, batch.lastClientId, batch.errcode])).toEqual([
      ["dsh:m0000", "dsh:m0039", 0],
      ["dsh:m0040", "dsh:m0079", 0],
      ["dsh:m0080", "dsh:m0119", 0],
      ["dsh:m0120", "dsh:m0149", 0],
    ]);
    expect(result.preview).toHaveLength(150);
  });

  it("stops at the first batch with a non-zero errcode", async () => {
    let calls = 0;
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => history(250),
      upload: async () => (++calls === 2 ? 1005 : 0),
    });

    expect(calls).toBe(2);
    expect(result.success).toBe(false);
    expect(result.batches.map((batch) => batch.errcode)).toEqual([0, 1005]);
  });

  it("records a thrown upload error and stops", async () => {
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => history(3),
      upload: async () => { throw new Error("importHistoryMsgs 500: boom"); },
    });

    expect(result.success).toBe(false);
    expect(result.batches).toEqual([
      expect.objectContaining({ index: 0, count: 3, error: "importHistoryMsgs 500: boom" }),
    ]);
    expect(result.batches[0].errcode).toBeUndefined();
  });

  it("succeeds without uploading when the session has no history", async () => {
    let calls = 0;
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => [],
      upload: async () => { calls += 1; return 0; },
    });

    expect(calls).toBe(0);
    expect(result).toMatchObject({ success: true, exported: 0, batches: [], preview: [] });
  });

  it("previews the first non-empty text compactly", async () => {
    const long = `第一行\n${"x".repeat(200)}`;
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => [message("dsh:a", 1, 2, long)],
      upload: async () => 0,
    });

    expect(result.preview[0].text.startsWith("第一行 xxx")).toBe(true);
    expect(result.preview[0].text.endsWith("…")).toBe(true);
    expect(result.preview[0].itemTypes).toEqual([1]);
  });

  it("attaches upload diagnostics without credentials or the request body", async () => {
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => history(2),
      upload: async (_batch, onExchange) => {
        onExchange({
          method: "POST",
          url: "https://example.test/ilink/ilinkapp/weclaw/mini/WeClawImportHistoryMsgs",
          requestHeaders: { authorization: "Bearer sample-token", "Content-Type": "application/json" },
          requestBytes: 321,
          startedAt: 1,
          durationMs: 9,
          status: 200,
          responseHeaders: { "Set-Cookie": "sample-cookie" },
          responseBody: '{"errcode":1002}',
        });
        return 1002;
      },
    });

    const http = result.batches[0].http;
    expect(http).toMatchObject({
      status: 200, responseBody: '{"errcode":1002}', requestBytes: 321,
      requestHeaders: { authorization: "Bearer <bot-token>", "Content-Type": "application/json" },
      responseHeaders: { "Set-Cookie": "<redacted>" },
    });
    expect(JSON.parse(http!.requestBodyPreview)).toEqual({ session_id: "s1", message_count: 2 });
  });

  it("builds a curl command per batch without sending in dry-run mode", async () => {
    let uploads = 0;
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => history(150),
      upload: async () => { uploads += 1; return 0; },
      curl: {
        dryRun: true,
        buildRequest: (batch) => {
          const request = buildImportHistoryMsgsRequest({
            baseUrl: "https://hermitkit.weixin.qq.com",
            token: "tok",
            body: { session_id: "s1", messages: batch },
          });
          return { ...request, headers: { ...request.headers, "Content-Length": "9" } };
        },
      },
    });

    expect(uploads).toBe(0);
    expect(result).toMatchObject({ dryRun: true, success: true });
    expect(result.batches).toHaveLength(4);
    expect(result.batches[1].curl).toContain("-H 'Authorization: Bearer <bot-token>'");
    expect(result.batches[1].curl).not.toContain("Bearer tok");
    expect(result.batches[1].curl).not.toContain("Content-Length");
    expect(result.batches[1].curl).not.toContain("@");
    const body = shellArgs(result.batches[1].curl!).at(-1)!;
    const payload = JSON.parse(body);
    expect(payload).toMatchObject({ session_id: "s1", encoded: true, compression: "gzip" });
    expect(payload).not.toHaveProperty("messages");
    expect(JSON.parse(gunzipSync(Buffer.from(payload.encoded_messages, "base64")).toString("utf8"))).toEqual(history(150).slice(40, 80));
  });

  it("uploads without preparing a replay template in upload mode", async () => {
    const result = await runHistorySyncDebug({
      sessionId: "s1",
      localSessionId: "local-1",
      exportMessages: async () => history(2),
      upload: async () => 1005,
      curl: {
        dryRun: false,
        buildRequest: () => { throw new Error("unexpected replay request"); },
      },
    });

    expect(result).toMatchObject({ dryRun: false, success: false });
    expect(result.batches[0]).toMatchObject({ errcode: 1005 });
    expect(result.batches[0]).not.toHaveProperty("curl");
  });
});

/** Run the command's arguments through a real shell and return what curl would receive. */
function shellArgs(curl: string): string[] {
  const args = curl.replace(/^curl /u, "").replace(/ \\\n {2}/gu, " ");
  return execFileSync("sh", ["-c", `for a in ${args}; do printf '%s\\0' "$a"; done`], { encoding: "utf8" })
    .split("\0")
    .slice(0, -1);
}

describe("toCurl", () => {
  it("inlines the body and quotes values so the shell passes them through unchanged", () => {
    const body = JSON.stringify({ text: "it's 你好 $HOME `x`\nline2", at: "@file" });
    const curl = toCurl({ method: "POST", url: "https://x.test/a?b=1&c=2", headers: { "X-Odd": "it's $HOME" }, body });
    expect(shellArgs(curl)).toEqual([
      "-sS", "-X", "POST", "https://x.test/a?b=1&c=2",
      "-H", "X-Odd: it's $HOME",
      "--data-raw", body,
    ]);
  });
});
