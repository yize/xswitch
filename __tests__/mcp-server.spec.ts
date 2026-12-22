import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeJsonLine,
  JsonLineDecoder,
} from "../mcp/protocol.js";
import mcpPackage from "../mcp/package.json";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

async function waitForSocket(socketPath: string) {
  const deadline = Date.now() + 3_000;
  while (!fs.existsSync(socketPath)) {
    if (Date.now() > deadline) throw new Error("MCP socket was not created");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("XSwitch MCP server", () => {
  it(
    "waits for the extension handshake, advertises tools, and relays calls",
    async () => {
      const tempDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), "xswitch-mcp-test-")
      );
      const socketPath = path.join(tempDirectory, "bridge.sock");
      cleanup.push(() => fs.rmSync(tempDirectory, { recursive: true, force: true }));

      const client = new Client({ name: "xswitch-test", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          process.env.XSWITCH_MCP_SERVER_PATH || path.resolve("mcp/server.js"),
        ],
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] =>
              Boolean(entry[1])
            )
          ),
          XSWITCH_MCP_SOCKET: socketPath,
        },
      });
      await client.connect(transport);
      cleanup.push(() => client.close());
      expect(client.getServerVersion()).toMatchObject({
        name: "xswitch",
        version: mcpPackage.version,
      });

      const earlyResponsePromise = client.callTool({
        name: "get_xswitch_state",
        arguments: {},
      });
      await waitForSocket(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const extension = net.createConnection(socketPath);
      cleanup.push(() => {
        extension.destroy();
      });
      const decoder = new JsonLineDecoder();
      extension.on("data", (chunk) => {
        for (const message of decoder.push(chunk)) {
          if (message.type === "request" && message.method === "get_state") {
            extension.write(
              encodeJsonLine({
                type: "response",
                id: message.id,
                result: { extension_enabled: true, groups: [] },
              })
            );
          } else if (
            message.type === "request" &&
            message.method === "list_backups"
          ) {
            extension.write(
              encodeJsonLine({
                type: "response",
                id: message.id,
                result: { backups: [] },
              })
            );
          } else if (
            message.type === "request" &&
            message.method === "restore_backup"
          ) {
            extension.write(
              encodeJsonLine({
                type: "response",
                id: message.id,
                result: { restored_backup_id: "test-backup" },
              })
            );
          }
        }
      });
      extension.write(
        encodeJsonLine({ type: "hello", extension_version: "test" })
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "get_xswitch_state",
          "upsert_xswitch_rule_group",
          "delete_xswitch_rule_group",
          "set_xswitch_enabled",
          "set_xswitch_options",
          "list_xswitch_backups",
          "restore_xswitch_backup",
        ])
      );

      const deleteTool = tools.tools.find(
        (tool) => tool.name === "delete_xswitch_rule_group"
      );
      expect(deleteTool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      });

      const response = await earlyResponsePromise;
      expect(response.isError).not.toBe(true);
      expect(JSON.stringify(response.content)).toContain("extension_enabled");

      const backups = await client.callTool({
        name: "list_xswitch_backups",
        arguments: {},
      });
      expect(backups.isError).not.toBe(true);
      expect(JSON.stringify(backups.content)).toContain("backups");

      const restored = await client.callTool({
        name: "restore_xswitch_backup",
        arguments: {},
      });
      expect(restored.isError).not.toBe(true);
      expect(JSON.stringify(restored.content)).toContain("test-backup");
    },
    10_000
  );

  async function startClient(socketPath: string) {
    const client = new Client({ name: "xswitch-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          process.env.XSWITCH_MCP_SERVER_PATH || path.resolve("mcp/server.js"),
        ],
        env: { PATH: process.env.PATH || "", HOME: os.homedir(), XSWITCH_MCP_SOCKET: socketPath },
        stderr: "ignore",
      })
    );
    cleanup.push(() => client.close());
    return client;
  }

  /** 模拟扩展：握手后把每个请求的方法名回传；通道断开就重连，与 native host 一致 */
  function startExtension(socketPath: string, responseDelay = 0) {
    let stopped = false;
    let connections = 0;
    let socket: net.Socket;
    const connect = () => {
      if (stopped) return;
      socket = net.createConnection(socketPath);
      const decoder = new JsonLineDecoder();
      socket.on("connect", () => {
        connections += 1;
        socket.write(encodeJsonLine({ type: "hello", extension_version: "test" }));
      });
      socket.on("data", (chunk) => {
        for (const message of decoder.push(chunk)) {
          const target = socket;
          setTimeout(() => {
            if (target.destroyed) return;
            target.write(
              encodeJsonLine({ type: "response", id: message.id, result: message.method })
            );
          }, responseDelay);
        }
      });
      socket.on("error", () => undefined);
      socket.on("close", () => setTimeout(connect, 50));
    };
    connect();
    cleanup.push(() => {
      stopped = true;
      socket.destroy();
    });
    return { connections: () => connections };
  }

  function createSocketPath() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "xswitch-mcp-test-"));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    return path.join(directory, "bridge.sock");
  }

  async function expectCallWorks(client: Client) {
    const response = await client.callTool({ name: "get_xswitch_state", arguments: {} });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(JSON.stringify(response.content)).toContain("get_state");
  }

  it("an idle session does not hold the bridge, so sessions take turns", async () => {
    const socketPath = createSocketPath();
    const first = await startClient(socketPath);
    const second = await startClient(socketPath);
    await first.listTools();
    await second.listTools();
    // 只启动、不调用的会话不占用通道
    expect(fs.existsSync(socketPath)).toBe(false);

    startExtension(socketPath);
    await expectCallWorks(first);
    await expectCallWorks(second);
    await expectCallWorks(first);
  }, 15_000);

  it("consecutive calls reuse the connection, which is released once idle", async () => {
    const socketPath = createSocketPath();
    const client = await startClient(socketPath);
    const extension = startExtension(socketPath);
    await expectCallWorks(client);
    await expectCallWorks(client);
    expect(extension.connections()).toBe(1);

    // 没有别的会话在等，也会在闲置后让出，不留下 socket 文件
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    expect(fs.readdirSync(path.dirname(socketPath))).toEqual([]);
    await expectCallWorks(client);
  }, 15_000);

  it("a waiting session does not interrupt a call in progress", async () => {
    const socketPath = createSocketPath();
    const clients = await Promise.all([1, 2, 3].map(() => startClient(socketPath)));
    startExtension(socketPath, 600);
    await Promise.all(
      clients.flatMap((client) => [expectCallWorks(client), expectCallWorks(client)])
    );
  }, 15_000);

  it.each([0, 150])(
    "a session calling back to back (every %i ms) does not starve others",
    async (interval) => {
      const socketPath = createSocketPath();
      const busy = await startClient(socketPath);
      const waiting = await startClient(socketPath);
      startExtension(socketPath, 200);
      await expectCallWorks(busy);
      let stop = false;
      const calls: Promise<void>[] = [];
      // interval 为 0 时一个接一个，否则首尾重叠，占用方始终有调用在进行
      const loop = (async () => {
        while (!stop) {
          const call = expectCallWorks(busy);
          calls.push(call);
          await (interval ? new Promise((r) => setTimeout(r, interval)) : call);
        }
      })();
      const startedAt = Date.now();
      await expectCallWorks(waiting);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      stop = true;
      await loop;
      await Promise.all(calls);
    },
    15_000
  );

  it("does not keep probing an older server that never answers", async () => {
    const socketPath = createSocketPath();
    // 0.4.0 每收到一个新连接就断开扩展，反复探测会让那个会话一直失败
    let probes = 0;
    const older = net.createServer((socket) => {
      probes += 1;
      socket.resume();
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => older.listen(socketPath, resolve));
    const client = await startClient(socketPath);
    const call = expectCallWorks(client);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(probes).toBe(1);
    await new Promise((resolve) => older.close(resolve));
    startExtension(socketPath);
    await call;
  }, 15_000);

  it("takes over the socket file left by a killed session", async () => {
    const socketPath = createSocketPath();
    const holder = spawnSync(
      process.execPath,
      [
        "-e",
        `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, "SIGKILL"))`,
      ]
    );
    expect(holder.signal).toBe("SIGKILL");
    expect(fs.existsSync(socketPath)).toBe(true);

    const clients = await Promise.all([1, 2, 3].map(() => startClient(socketPath)));
    startExtension(socketPath);
    await Promise.all(clients.map(expectCallWorks));
  }, 15_000);
});
