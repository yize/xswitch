#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getSocketPath, SOCKET_DIRECTORY } from "./ipc.js";
import {
  encodeJsonLine,
  JsonLineDecoder,
  MAX_TO_EXTENSION_BYTES,
} from "./protocol.js";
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
/** 没有调用多久后让出通道。连续调用时不用每次重连，又不会长时间挡着别的会话 */
const IDLE_RELEASE_MS = 5_000;
/** 别的会话正在调用时最多等多久 */
const BUSY_WAIT_MS = 15_000;
const BUSY_RETRY_MS = 200;
/** 让给别的会话之后，自己至少隔这么久再抢，保证对方能接上 */
const YIELD_MS = 500;
/** 敲门后等占用方回应多久；旧版本不会回应 */
const KNOCK_REPLY_MS = 100;
/** 占用方是旧版本时隔多久再敲一次门。0.4.0 每被连一下都会断开它的扩展连接，不能频繁敲。Windows 的管道看不出占用方换了没有，只能敲得勤一点 */
const KNOCK_AGAIN_MS = process.platform === "win32" ? 3_000 : 8_000;
const socketPath = getSocketPath();

/** 另一个 AI 会话的 MCP 服务正占用着通道 */
class BridgeBusyError extends Error {
  constructor() {
    super(
      "Another AI session is using XSwitch and did not release it in time. Sessions take turns automatically, so make sure Chrome is running and call this tool again in a moment. If it keeps failing, that session probably runs xswitch-mcp 0.5.0 or older, which holds the connection until it exits: close that session."
    );
  }
}

/**
 * 正式路径上 socket 文件的身份，不存在时为 null。
 * inode 号删除后可能马上被复用，所以加上创建时写入的修改时间。
 */
function socketFileIdentity() {
  try {
    const stat = fs.statSync(socketPath, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.mtimeMs}` : null;
  } catch {
    return null;
  }
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class BridgeStoppedError extends Error {
  constructor() {
    super("XSwitch MCP server stopped");
  }
}

/**
 * 与扩展之间的本机通道。同一时间只有一个会话能占用，所以只在有调用时占用：
 * 调用结束后闲置一会儿就让出，有别的会话在等则立即让出。
 */
class ExtensionBridge {
  /** @type {net.Server | null} */
  server = null;
  /** @type {string | null} 自己创建的 socket 文件的身份，用来判断它是否还是自己的 */
  socketIdentity = null;
  /** @type {Promise<void> | null} */
  listening = null;
  closed = false;
  /** 已占到通道、正在进行的调用数，大于 0 时不能让出 */
  activeCalls = 0;
  /** 占用期间有别的会话来敲过门，在等着用 */
  wanted = false;
  /** 上次让给别的会话的时间 */
  yieldedAt = 0;
  /** @type {Array<() => void>} 等本会话让出通道后再重新排队的调用 */
  releaseWaiters = [];
  /** @type {NodeJS.Timeout | undefined} */
  idleTimer = undefined;
  /** @type {Set<net.Socket>} 所有已接入的连接，包括还没握手的 */
  sockets = new Set();
  /** @type {net.Socket | null} */
  socket = null;
  /** @type {string | null} */
  extensionVersion = null;
  /** @type {Map<string, PendingRequest>} */
  pending = new Map();
  /** @type {Set<ConnectionWaiter>} */
  connectionWaiters = new Set();

  /**
   * 占到通道并登记一次调用；别的会话在用就等它让出。
   * @returns {Promise<void>}
   */
  async #enter() {
    for (;;) {
      if (this.closed) throw new BridgeStoppedError();
      if (this.server && this.wanted && this.activeCalls > 0) {
        // 别的会话在等：新调用不再搭这一轮，否则调用首尾重叠时永远轮不到对方
        await /** @type {Promise<void>} */ (
          new Promise((resolve) => this.releaseWaiters.push(resolve))
        );
      } else if (this.#canUse()) {
        this.activeCalls += 1;
        clearTimeout(this.idleTimer);
        return;
      } else {
        this.listening ??= this.#listenWhenFree().finally(() => {
          this.listening = null;
        });
        await this.listening;
      }
    }
  }

  /** socket 文件可能被用户删掉；还有请求在等扩展回应时继续用现有连接，不打断它 */
  #canUse() {
    return Boolean(
      this.server?.listening && (this.#ownsSocket() || this.pending.size > 0)
    );
  }

  #ownsSocket() {
    if (!this.server?.listening) return false;
    if (process.platform === "win32") return true;
    return (
      this.socketIdentity !== null && socketFileIdentity() === this.socketIdentity
    );
  }

  async #listenWhenFree() {
    const deadline = Date.now() + BUSY_WAIT_MS;
    const yielding = this.yieldedAt + YIELD_MS - Date.now();
    if (yielding > 0) await sleep(yielding);
    /** @type {string | null} 已确认是旧版本的占用方，不会通知我们，只能看文件有没有变 */
    let silentOwner = null;
    let knockAgainAt = 0;
    for (;;) {
      if (this.closed) throw new BridgeStoppedError();
      try {
        await this.#listen();
        return;
      } catch (error) {
        if (!(error instanceof BridgeBusyError) || Date.now() >= deadline) {
          throw error;
        }
      }
      const owner = process.platform === "win32" ? "pipe" : socketFileIdentity();
      if (owner === null) {
        // 刚好让出了。稍停一下：正式路径是失效的软链接时也会走到这里，不能空转
        await sleep(20);
        continue;
      }
      if (owner !== silentOwner || Date.now() >= knockAgainAt) {
        const outcome = await this.#knock(deadline);
        if (outcome === "released") continue;
        if (outcome === "stale") {
          // 异常退出的会话留下的文件。敲门期间可能已换成别的会话的，不能误删
          if (socketFileIdentity() === owner) fs.rmSync(socketPath, { force: true });
          continue;
        }
        silentOwner = owner;
        knockAgainAt = Date.now() + KNOCK_AGAIN_MS;
      }
      await sleep(BUSY_RETRY_MS);
    }
  }

  /**
   * 告诉占用方有人在等，并保持连接直到它让出或退出（两种情况连接都会断开）。
   * @param {number} deadline
   * @returns {Promise<"released" | "stale" | "silent">} silent 表示对方没有回应，是旧版本
   */
  #knock(deadline) {
    return new Promise((resolve) => {
      const socket = net.createConnection(socketPath);
      const decoder = new JsonLineDecoder();
      let queued = false;
      /** @param {"released" | "stale" | "silent"} outcome */
      const finish = (outcome) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(outcome);
      };
      let timer = setTimeout(() => finish("silent"), KNOCK_REPLY_MS);
      socket.on("connect", () => socket.write(encodeJsonLine({ type: "waiting" })));
      socket.on("data", (chunk) => {
        try {
          if (queued || !decoder.push(chunk).some((m) => m?.type === "queued")) return;
        } catch {
          return;
        }
        queued = true;
        clearTimeout(timer);
        timer = setTimeout(
          () => finish("released"),
          Math.max(0, deadline - Date.now())
        );
      });
      socket.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
        const stale = error.code === "ECONNREFUSED" || error.code === "ENOTSOCK";
        finish(stale ? "stale" : queued || error.code === "ENOENT" ? "released" : "silent");
      });
      socket.on("close", () => finish(queued ? "released" : "silent"));
    });
  }

  /** 没有调用在进行时让出通道：有别的会话在等就立即让，否则闲置一会儿再让 */
  #releaseWhenIdle() {
    clearTimeout(this.idleTimer);
    if (this.activeCalls > 0 || !this.server) return;
    if (this.wanted) {
      this.yieldedAt = Date.now();
      void this.#closeServer();
      return;
    }
    this.idleTimer = setTimeout(() => void this.#closeServer(), IDLE_RELEASE_MS);
  }

  /** 让出通道的动作在第一个 await 之前同步完成，之后可以马上重新占用 */
  async #closeServer() {
    clearTimeout(this.idleTimer);
    const server = this.server;
    if (process.platform !== "win32" && this.#ownsSocket()) {
      try {
        fs.rmSync(socketPath, { force: true });
      } catch (error) {
        // 删不掉也不影响：之后会被当成残留文件清理。不能因此让整个进程退出
        process.stderr.write(`[xswitch-mcp] Cannot remove socket file: ${error}\n`);
      }
    }
    this.server = null;
    this.socketIdentity = null;
    this.wanted = false;
    for (const socket of this.sockets) socket.destroy();
    for (const resolve of this.releaseWaiters.splice(0)) resolve();
    if (server) await new Promise((resolve) => server.close(resolve));
  }

  async #listen() {
    // 自己之前的监听已经失效（socket 文件不在了），先关掉
    await this.#closeServer();
    if (process.platform === "win32") {
      this.server = await this.#createServer(socketPath);
    } else {
      fs.mkdirSync(SOCKET_DIRECTORY, { recursive: true, mode: 0o700 });
      fs.chmodSync(SOCKET_DIRECTORY, 0o700);
      // 先在自己的临时文件上监听，再用硬链接挂到正式路径：正式路径一出现就能连上，
      // 已被占用时 link 会失败。直接监听正式路径的话，关闭时 Node 会按路径删文件，
      // 可能删掉刚接手的会话的文件
      // 名字要短：macOS 上 socket 路径最长约 103 字节
      const ownPath = path.join(
        path.dirname(socketPath),
        `.x${process.pid.toString(36)}`
      );
      fs.rmSync(ownPath, { force: true });
      const server = await this.#createServer(ownPath);
      try {
        fs.chmodSync(ownPath, 0o600);
        fs.linkSync(ownPath, socketPath);
        this.server = server;
        this.socketIdentity = socketFileIdentity();
      } catch (error) {
        server.close();
        const { code } = /** @type {NodeJS.ErrnoException} */ (error);
        throw code === "EEXIST" ? new BridgeBusyError() : error;
      } finally {
        fs.rmSync(ownPath, { force: true });
      }
    }
    // 占用期间服务已被要求退出
    if (this.closed) {
      await this.#closeServer();
      throw new BridgeStoppedError();
    }
  }

  /**
   * @param {string} listenPath
   * @returns {Promise<net.Server>}
   */
  #createServer(listenPath) {
    const server = net.createServer((socket) => this.#accept(socket));
    return new Promise((resolve, reject) => {
      server.once("error", (/** @type {NodeJS.ErrnoException} */ error) => {
        reject(error.code === "EADDRINUSE" ? new BridgeBusyError() : error);
      });
      server.listen(listenPath, () => {
        server.removeAllListeners("error");
        resolve(server);
      });
    });
  }

  /** @param {net.Socket} socket */
  #accept(socket) {
    this.sockets.add(socket);
    const decoder = new JsonLineDecoder();
    socket.on("data", (chunk) => {
      try {
        for (const message of decoder.push(chunk)) {
          this.#handleMessage(socket, message);
        }
      } catch (error) {
        process.stderr.write(`[xswitch-mcp] Invalid bridge message: ${error}\n`);
        socket.destroy();
      }
    });
    // 对端异常断开时会先触发 error，没有监听会让整个进程退出
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (this.socket === socket) {
        this.socket = null;
        this.extensionVersion = null;
        this.#rejectPending(new Error("XSwitch extension disconnected"));
      }
    });
  }

  /**
   * @param {net.Socket} socket
   * @param {any} message 扩展发来的 JSON 消息，结构由扩展决定
   */
  #handleMessage(socket, message) {
    if (message?.type === "hello") {
      // 握手之后才算扩展连接：别的会话会连一下来探测通道是否被占用，
      // 不能让这种连接顶掉正在工作的扩展
      if (this.socket !== socket) {
        const previous = this.socket;
        this.socket = socket;
        if (previous) {
          this.#rejectPending(new Error("XSwitch extension reconnected"));
          previous.destroy();
        }
      }
      this.extensionVersion = message.extension_version || "unknown";
      this.#resolveConnectionWaiters();
      return;
    }
    if (message?.type === "waiting") {
      // 别的会话在等。回应之后它会保持连接，让出通道时连接断开就是通知
      this.wanted = true;
      socket.write(encodeJsonLine({ type: "queued" }));
      this.#releaseWhenIdle();
      return;
    }
    if (this.socket !== socket) return;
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
    await this.#enter();
    try {
      return await this.#request(method, params);
    } finally {
      this.activeCalls -= 1;
      this.#releaseWhenIdle();
    }
  }

  /**
   * @param {string} method
   * @param {unknown} params
   * @returns {Promise<unknown>}
   */
  async #request(method, params) {
    const socket = await this.#waitForConnection();
    if (socket.destroyed) throw new Error("XSwitch extension disconnected");
    const id = randomUUID();
    const line = encodeJsonLine({ type: "request", id, method, params });
    // native host 转给扩展时受 Chrome 的 1 MB 限制，超了直接说清楚，而不是等到超时
    if (Buffer.byteLength(line, "utf8") > MAX_TO_EXTENSION_BYTES) {
      throw new Error(
        `The ${method} request is larger than 1 MB, the most Chrome lets the native host send to the extension. Split it into smaller rule groups or shorten inline data: URLs.`
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`XSwitch extension timed out while handling ${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(line);
    });
  }

  async close() {
    this.closed = true;
    this.#rejectPending(new BridgeStoppedError());
    this.#rejectConnectionWaiters(new BridgeStoppedError());
    await this.#closeServer();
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
          "Domains (optionally with port/path prefix, e.g. 127.0.0.1:3000) or full URL prefixes whose responses get permissive CORS headers. An entry containing any of \\ [ ] ( ) * $ ^ is treated as an RE2 regex. Does not work for requests sent with credentials."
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
  // 启动时不占用通道：MCP 常配置在全局，每个会话都会启动一份，但多数用不到 XSwitch
  await mcp.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(
    `[xswitch-mcp] ${error instanceof Error ? error.message : String(error)}\n`
  );
  await bridge.close().catch(() => undefined);
  process.exit(1);
}
