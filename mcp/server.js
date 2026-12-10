#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getSocketPath, SOCKET_DIRECTORY } from "./ipc.js";
import { encodeJsonLine, JsonLineDecoder } from "./protocol.js";
import packageJson from "./package.json" with { type: "json" };

/** @typedef {import("@modelcontextprotocol/sdk/types.js").CallToolResult} CallToolResult */
/**
 * @typedef {object} PendingRequest
 * @property {(value: unknown) => void} resolve
 * @property {(error: Error) => void} reject
 * @property {NodeJS.Timeout} timer
 */
/**
 * @typedef {object} ConnectionWaiter
 * @property {(socket: net.Socket) => void} resolve
 * @property {(error: Error) => void} reject
 * @property {NodeJS.Timeout | undefined} timer
 */

const REQUEST_TIMEOUT_MS = 10_000;
const CONNECTION_TIMEOUT_MS = 5_000;
const socketPath = getSocketPath();

class ExtensionBridge {
  /** @type {net.Server | null} */
  server = null;
  /** @type {net.Socket | null} */
  socket = null;
  /** @type {string | null} */
  extensionVersion = null;
  /** @type {Map<string, PendingRequest>} */
  pending = new Map();
  /** @type {Set<ConnectionWaiter>} */
  connectionWaiters = new Set();

  async listen() {
    if (process.platform !== "win32") {
      fs.mkdirSync(SOCKET_DIRECTORY, { recursive: true, mode: 0o700 });
      fs.chmodSync(SOCKET_DIRECTORY, 0o700);
      await this.#removeStaleSocket();
    }

    const server = net.createServer((socket) => this.#accept(socket));
    this.server = server;
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      })
    );
    if (process.platform !== "win32") fs.chmodSync(socketPath, 0o600);
  }

  async #removeStaleSocket() {
    if (!fs.existsSync(socketPath)) return;
    const active = await new Promise((resolve) => {
      const probe = net.createConnection(socketPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, 300);
      probe.once("connect", () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (active) {
      throw new Error(
        "Another XSwitch MCP server is already running (another AI session is connected). XSwitch supports one MCP session at a time: close that session or stop its xswitch MCP server, then reconnect."
      );
    }
    fs.unlinkSync(socketPath);
  }

  /** @param {net.Socket} socket */
  #accept(socket) {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    this.socket = socket;
    const decoder = new JsonLineDecoder();
    socket.on("data", (chunk) => {
      try {
        for (const message of decoder.push(chunk)) this.#handleMessage(message);
      } catch (error) {
        process.stderr.write(`[xswitch-mcp] Invalid bridge message: ${error}\n`);
        socket.destroy();
      }
    });
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
        this.extensionVersion = null;
        this.#rejectPending(new Error("XSwitch extension disconnected"));
      }
    });
  }

  /** @param {any} message 扩展发来的 JSON 消息，结构由扩展决定 */
  #handleMessage(message) {
    if (message?.type === "hello") {
      this.extensionVersion = message.extension_version || "unknown";
      this.#resolveConnectionWaiters();
      return;
    }
    if (message?.type !== "response" || typeof message.id !== "string") return;
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
  }

  /** @param {Error} error */
  #rejectPending(error) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  #resolveConnectionWaiters() {
    if (!this.socket || this.socket.destroyed) return;
    for (const waiter of this.connectionWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(this.socket);
    }
    this.connectionWaiters.clear();
  }

  /** @param {Error} error */
  #rejectConnectionWaiters(error) {
    for (const waiter of this.connectionWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.connectionWaiters.clear();
  }

  /** @returns {Promise<net.Socket>} */
  #waitForConnection() {
    if (this.socket && !this.socket.destroyed && this.extensionVersion) {
      return Promise.resolve(this.socket);
    }
    return new Promise((resolve, reject) => {
      /** @type {ConnectionWaiter} */
      const waiter = { resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        this.connectionWaiters.delete(waiter);
        reject(
          new Error(
            "XSwitch extension did not connect within 5 seconds. Confirm the native host extension ID, then open XSwitch settings once."
          )
        );
      }, CONNECTION_TIMEOUT_MS);
      this.connectionWaiters.add(waiter);
    });
  }

  /**
   * @param {string} method
   * @param {unknown} [params]
   * @returns {Promise<unknown>}
   */
  async call(method, params = {}) {
    const socket = await this.#waitForConnection();
    if (socket.destroyed) throw new Error("XSwitch extension disconnected");
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`XSwitch extension timed out while handling ${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(encodeJsonLine({ type: "request", id, method, params }));
    });
  }

  async close() {
    this.#rejectPending(new Error("XSwitch MCP server stopped"));
    this.#rejectConnectionWaiters(new Error("XSwitch MCP server stopped"));
    this.socket?.destroy();
    // 只清理自己创建的 socket。启动失败（例如另一个会话的服务已在监听）时
    // 这里不能删文件，否则会把正在工作的那个服务的 socket 一并删掉。
    const ownsSocket = Boolean(this.server?.listening);
    const server = this.server;
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (ownsSocket && process.platform !== "win32" && fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
  }
}

const bridge = new ExtensionBridge();
const mcp = new McpServer({ name: "xswitch", version: packageJson.version });

/**
 * @param {unknown} value
 * @returns {CallToolResult}
 */
function result(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

/**
 * 把业务函数包成 MCP 工具回调：结果转成 JSON 文本，异常转成 isError 结果。
 * @template T
 * @param {(input: T) => unknown} handler
 * @returns {(input: T) => Promise<CallToolResult>}
 */
function tool(handler) {
  return async (input) => {
    try {
      return result(await handler(input));
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: error instanceof Error ? error.message : String(error),
          },
        ],
      };
    }
  };
}

mcp.registerTool(
  "get_xswitch_state",
  {
    title: "Get XSwitch state",
    description:
      "Read XSwitch's enabled state, global options, rule groups (proxy rules, CORS patterns, dev-server mappings), and rule_status: whether the browser actually accepted the current rules and which ones were skipped and why. Call this before changing existing rules.",
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  tool(() => bridge.call("get_state"))
);

mcp.registerTool(
  "list_xswitch_backups",
  {
    title: "List XSwitch backups",
    description:
      "List the local snapshots created automatically before recent MCP changes. Backup contents stay in the extension and are not returned.",
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  tool(() => bridge.call("list_backups"))
);

mcp.registerTool(
  "upsert_xswitch_rule_group",
  {
    title: "Create or update an XSwitch rule group",
    description:
      "Create a rule group when group_id is omitted, or partially update an existing group. Omitted fields are preserved. A local rollback snapshot is created before writing. The response includes rule_status (applied, active_browser_rules, skipped_rules with reasons); if the browser rejects the whole batch the write is rolled back and an error is returned. To run a local dev server on a production page, prefer map_xswitch_dev_server over hand-written proxy rules.",
    inputSchema: {
      group_id: z.string().optional().describe("Existing group ID; omit to create"),
      name: z.string().min(1).optional().describe("Required when creating"),
      active: z.boolean().optional(),
      proxy: z
        .array(z.tuple([z.string(), z.string()]))
        .optional()
        .describe(
          "[match, replacement] pairs. A match containing any of \\ [ ] ( ) * $ ^ is a regex (RE2 syntax: no lookahead/lookbehind/backreferences), otherwise a literal substring. Use $1..$9 in the replacement for capture groups. The first match in the URL is replaced, and the resulting URL is matched against all rules again, so a rule whose output still matches its own pattern loops forever. WebSocket connections cannot be redirected."
        ),
      cors: z
        .array(z.string())
        .optional()
        .describe(
          "Plain domains (optionally with port/path prefix, e.g. 127.0.0.1:3000) whose responses get permissive CORS headers. Regex is not supported here. Does not work for requests sent with credentials."
        ),
      dev: z
        .array(
          z.object({
            page: z.string(),
            server: z.string(),
            entry: z.string().optional(),
            styles: z.string().optional(),
          })
        )
        .optional()
        .describe("Dev-server mappings; see map_xswitch_dev_server for field meanings."),
      headers: z
        .array(
          z.object({
            match: z.string(),
            request: z.record(z.string(), z.string().nullable()).optional(),
            response: z.record(z.string(), z.string().nullable()).optional(),
          })
        )
        .optional()
        .describe(
          "Header rules. match uses the same literal-or-RE2 syntax as proxy matches and is tested against the request URL (for a redirected request, the target URL). request/response map header names to a value to set, or null to remove. Use this to re-add Authorization on a redirect target: browsers drop it on cross-origin redirects. Values are stored in plain text in the extension."
        ),
      pages: z
        .array(z.string())
        .optional()
        .describe(
          "Domains (e.g. app.example.com) of the pages this group applies to. When set, the group's proxy, cors and headers rules only affect requests made by pages on those domains, including subdomains; address-bar navigations are not affected. Empty array removes the restriction."
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  tool((input) => bridge.call("upsert_rule_group", input))
);

mcp.registerTool(
  "map_xswitch_dev_server",
  {
    title: "Run a local dev server on a live page",
    description:
      "Make a deployed page load its front-end code from a local dev server (Vite and similar), so local edits show up on the real origin with real cookies and data, including hot module reload, without deploying. XSwitch swaps the page's entry script for a loader that replays the dev server's index.html module scripts, replaces the deployed stylesheets with an empty one, forwards dev-only asset paths, adds CORS headers for the dev server, and strips the page's Content-Security-Policy header. One mapping per page origin; calling again updates it. After enabling, reload the page and check window.__xswitch_dev__.status in the page ('ready' or 'error'). Only front-end assets are replaced; server-rendered HTML and backend behaviour still come from the deployed site.",
    inputSchema: {
      page: z
        .string()
        .describe("Deployed page URL; only its origin is used, e.g. https://app.example.com"),
      server: z
        .string()
        .describe(
          "Local dev server URL including the app's base path, e.g. http://localhost:5173/ or http://localhost:5173/static/dist/"
        ),
      entry: z
        .string()
        .optional()
        .describe(
          "RE2 path regex (starting with /) for the deployed entry script(s) to replace. Default matches .js files in any assets/ directory."
        ),
      styles: z
        .string()
        .optional()
        .describe(
          "RE2 path regex (starting with /) for deployed stylesheets to replace with an empty one. Default matches .css files in any assets/ directory."
        ),
      enabled: z
        .boolean()
        .optional()
        .describe("false turns the mapping off but keeps it; default true"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  tool((input) => bridge.call("map_dev_server", input))
);

mcp.registerTool(
  "delete_xswitch_rule_group",
  {
    title: "Delete an XSwitch rule group",
    description:
      'Delete a non-default rule group after creating a local rollback snapshot. The default group "0" is protected.',
    inputSchema: { group_id: z.string() },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  tool((input) => bridge.call("delete_rule_group", input))
);

mcp.registerTool(
  "set_xswitch_enabled",
  {
    title: "Enable or disable XSwitch",
    description:
      "Turn all XSwitch request rewriting on or off. The previous state is backed up locally.",
    inputSchema: { enabled: z.boolean() },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  tool((input) => bridge.call("set_extension_enabled", input))
);

mcp.registerTool(
  "set_xswitch_options",
  {
    title: "Update XSwitch global options",
    description:
      "Partially update cache clearing or CORS response rewriting. Omitted options are preserved.",
    inputSchema: {
      clear_cache_enabled: z.boolean().optional(),
      cors_enabled: z.boolean().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  tool((input) => bridge.call("set_options", input))
);

mcp.registerTool(
  "restore_xswitch_backup",
  {
    title: "Restore an XSwitch backup",
    description:
      "Restore a specific local snapshot by backup_id, or omit backup_id to undo the most recent successful MCP change. The current state is backed up first, so the restore itself can also be undone.",
    inputSchema: {
      backup_id: z.string().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  tool((input) => bridge.call("restore_backup", input))
);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await mcp.close();
  await bridge.close();
}

process.on("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
process.stdin.on("end", () => void shutdown().finally(() => process.exit(0)));

try {
  await bridge.listen();
  await mcp.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(
    `[xswitch-mcp] ${error instanceof Error ? error.message : String(error)}\n`
  );
  await bridge.close().catch(() => undefined);
  process.exit(1);
}
