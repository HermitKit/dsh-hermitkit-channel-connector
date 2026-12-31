import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHermitKitClient, sendMessageHermitKit, type HermitKitClient, type MessageItem } from "@hermitkit/hermitkit-channel-sdk";
import { OutboundTurn, type OutboundClient } from "./outbound-stream.js";

type Socket = EventEmitter & { send(text: string): void; terminate(): void };
type SocketServer = EventEmitter & { clients: Set<Socket>; close(done: () => void): void };
const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(require.resolve("@hermitkit/hermitkit-channel-sdk/package.json"))("ws") as {
  WebSocketServer: new (options: { server: Server }) => SocketServer;
};
type WireMessage = { client_id: string; root_id?: string; item_list?: MessageItem[] };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture(options: { blockFirstSync?: boolean; failSync?: boolean; messageIdBase?: bigint } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "hermitkit-dsh-buffered-"));
  const pieces: Array<Record<string, unknown>> = [];
  const messages: WireMessage[] = [];
  const syncs: Array<{ seqs: number[]; endSeq: number; aborted: boolean }> = [];
  const inFlight = { current: 0, max: 0 };
  const ids = new Map<string, bigint>();
  const errors: unknown[] = [];
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const syncStarted = new Promise<void>(resolve => { entered = resolve; });
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const part of request) text += part.toString();
    const body = JSON.parse(text);
    response.setHeader("Content-Type", "application/json");
    if (request.url?.endsWith("/genmessageidwithcliid")) {
      if (!ids.has(body.client_id)) ids.set(body.client_id, (options.messageIdBase ?? 100n) + BigInt(ids.size));
      response.end(`{"ret":0,"message_id":${ids.get(body.client_id)}}`);
    } else if (request.url?.endsWith("/sendmessage")) {
      // Read the uint64 directly from the wire so JSON.parse cannot round it.
      messages.push({ ...body.msg, root_id: /"root_id"\s*:\s*(\d+)/.exec(text)?.[1] });
      response.end('{"ret":0}');
    } else { response.writeHead(404); response.end('{"ret":404}'); }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket: Socket) => socket.on("message", (data: Buffer) => {
    void (async () => {
      const frame = JSON.parse(data.toString()), body = JSON.parse(frame.content);
      let reply: Record<string, unknown> = { base_response: { ret: 0 } };
      if (frame.http.path.endsWith("/web_init_stream")) reply.stream_ticket = "fixture";
      else {
        inFlight.current++; inFlight.max = Math.max(inFlight.max, inFlight.current);
        syncs.push({ seqs: (body.up_piece_list ?? []).map((part: { piece_seq: number }) => part.piece_seq), endSeq: body.end_up_piece_seq, aborted: Boolean(body.abort_info) });
        if (syncs.length === 1) { entered(); if (options.blockFirstSync) await gate; }
        if (options.failSync && !body.abort_info) reply = { base_response: { ret: 1, errmsg: "fixture failure" } };
        else for (const part of body.up_piece_list ?? []) {
          const piece = JSON.parse(Buffer.from(part.piece_data, "base64").toString());
          if (piece.kind) pieces.push(piece);
        }
        inFlight.current--;
      }
      socket.send(JSON.stringify({ seq: frame.seq, content: JSON.stringify(reply) }));
    })().catch(error => errors.push(error));
  }));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  const client = createHermitKitClient({ token: "fixture", accountId: "fixture", stateDir, baseUrl: `http://127.0.0.1:${address.port}` });
  cleanup.push(async () => {
    release();
    await client.stop();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(resolve));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
    expect(errors).toEqual([]);
  });
  return { client, pieces, messages, syncs, inFlight, syncStarted, release };
}

function makeTurn(client: HermitKitClient) {
  const turn = new OutboundTurn(client, "user", { groupId: "00042", contextToken: "context" }, "protocol", () => {}, undefined, "scope");
  return {
    push(text: string) { turn.push({ type: "text-delta", turn: 1, step: 1, text }); },
    async finish(text: string) {
      turn.push({ type: "assistant-message", turn: 1, step: 1, messageId: "reply", text, blocks: [{ type: "text", text }] });
      await turn.complete({ text, reason: "completed", turn: 1 });
    },
  };
}

describe("buffered SDK transport", () => {
  it("queues during an in-flight request, batches pieces and waits for completion", async () => {
    const wire = await fixture({ blockFirstSync: true });
    const run = makeTurn(wire.client);
    const text = "🐚".repeat(2_000) + "尾";
    run.push(text);
    await wire.syncStarted;
    let finished = false;
    const completion = run.finish(text).then(() => { finished = true; });
    expect(finished).toBe(false);
    expect(wire.syncs).toHaveLength(1);
    wire.release();
    await completion;
    expect(wire.messages.length).toBeGreaterThanOrEqual(3);
    for (const msg of wire.messages) {
      expect(msg).toMatchObject({ group_id: "00042", to_user_id: "user", context_token: "context" });
    }
    const data = wire.syncs.filter(sync => !sync.endSeq);
    expect(data.length).toBeLessThanOrEqual(7);
    expect(data.some(sync => sync.seqs.length > 1)).toBe(true);
    expect(data.every(sync => sync.seqs.length <= 10)).toBe(true);
    expect(wire.inFlight.max).toBe(1);
    const seqs = wire.syncs.flatMap(sync => sync.seqs);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => index + 1));
    const results = wire.pieces.filter(piece => piece.kind === "result");
    const deltas = results.filter(piece => typeof piece.delta === "string").map(piece => String(piece.delta));
    expect(deltas.every(delta => Array.from(delta).length <= 40)).toBe(true);
    expect(deltas.join("")).toBe(text);
    expect(results.at(-1)).toMatchObject({ phase: "end", full: text });
    expect(wire.messages.filter(message => message.item_list?.some(item => item.type === 1))).toEqual([
      expect.objectContaining({ client_id: "dsh:scope:reply", item_list: [{ type: 1, text_item: { text } }] }),
    ]);
  });

  it("flushes a short live snapshot before the native turn completes", async () => {
    const wire = await fixture(), run = makeTurn(wire.client);
    run.push("短");
    await vi.waitFor(() => expect(wire.pieces.some(piece => piece.delta === "短")).toBe(true));
    expect(wire.messages.flatMap(message => message.item_list ?? []).some(item => item.type === 1)).toBe(false);
    await run.finish("短");
    expect(wire.pieces.at(-1)).toMatchObject({ kind: "result", phase: "end", full: "短" });
  });

  it("falls back over HTTP with the native history ID after background retries fail", async () => {
    const wire = await fixture({ failSync: true }), run = makeTurn(wire.client);
    const text = "complete answer after buffered delivery failed";
    run.push(text);
    await run.finish(text);
    expect(wire.pieces).toEqual([]);
    expect(wire.messages.filter(message => message.item_list?.some(item => item.type === 1))).toEqual([
      expect.objectContaining({ client_id: "dsh:scope:reply", item_list: [{ type: 1, text_item: { text } }] }),
    ]);
  });

  it("preserves each turn's exact uint64 root during HTTP fallback after a transport failure", async () => {
    const rootId = 7525905393341202056n;
    const wire = await fixture({ messageIdBase: rootId, failSync: true });
    const errors: unknown[] = [];
    const client: OutboundClient = {
      createStream: (to, options) => wire.client.createStream(to, options),
      sendText: (to, text, options) => wire.client.sendText(to, text, options),
      sendItem: (to, item, options) => sendMessageHermitKit({
        to, item, clientId: options.clientId, sessionId: options.sessionId, rootId: options.rootId,
        opts: { baseUrl: wire.client.account.baseUrl, token: "fixture", contextToken: options.contextToken, groupId: options.groupId },
      }),
      completeTurn: () => {},
    };
    const run = async (id: string) => {
      const previousErrors = errors.length;
      const turn = new OutboundTurn(client, "user", { contextToken: "context" }, "protocol", error => errors.push(error), undefined, "scope");
      turn.push({ type: "turn-start", turn: 1 });
      turn.push({ type: "reasoning-delta", turn: 1, step: 1, text: "读取目录" });
      turn.push({ type: "assistant-message", turn: 1, step: 1, messageId: `${id}-first`, text: "", blocks: [
        { type: "reasoning", text: "读取目录" },
        { type: "tool-call", callId: `${id}-call`, name: "Bash", args: { cmd: "pwd" }, argsJson: '{"cmd":"pwd"}' },
      ] });
      turn.push({ type: "tool-start", turn: 1, step: 1, callId: `${id}-call`, name: "Bash", args: { cmd: "pwd" } });
      await vi.waitFor(() => expect(errors).toHaveLength(previousErrors + 1));
      turn.push({ type: "tool-end", turn: 1, step: 1, messageId: `${id}-tool`, callId: `${id}-call`, name: "Bash", result: "/workspace", failed: false });
      turn.push({ type: "assistant-message", turn: 1, step: 2, messageId: `${id}-final`, text: "目录是 /workspace", blocks: [
        { type: "reasoning", text: "目录已确认" }, { type: "text", text: "目录是 /workspace" },
      ] });
      await turn.complete({ text: "目录是 /workspace", reason: "completed", turn: 1 });
    };

    await run("first");
    const first = wire.messages.filter(message => message.client_id.startsWith("dsh:scope:first-"));
    expect(first.map(message => message.item_list?.[0]?.type)).toEqual([10, 11, 12, 10, 1]);
    expect(new Set(first.map(message => message.client_id)).size).toBe(5);
    expect(first.map(message => message.root_id)).toEqual(Array(5).fill(rootId.toString()));
    expect(errors).toHaveLength(1);
    expect(wire.syncs.filter(sync => sync.aborted)).toHaveLength(1);

    await run("second");
    const second = wire.messages.filter(message => message.client_id.startsWith("dsh:scope:second-"));
    expect(second.map(message => message.item_list?.[0]?.type)).toEqual([10, 11, 12, 10, 1]);
    expect(new Set(second.map(message => message.client_id)).size).toBe(5);
    expect(second[0].root_id).toBeDefined();
    expect(second[0].root_id).not.toBe(rootId.toString());
    expect(second.every(message => message.root_id === second[0].root_id)).toBe(true);
    expect(errors).toHaveLength(2);
    expect(wire.syncs.filter(sync => sync.aborted)).toHaveLength(2);
  });
});
