#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST_NAME = "com.xswitch.mcp";
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_DIRECTORY = process.env.XSWITCH_MCP_INSTALL_DIR || path.join(os.homedir(), ".xswitch");
const RUNTIME_DIRECTORY = path.join(INSTALL_DIRECTORY, "runtime");
const NATIVE_HOST_SCRIPT = path.join(RUNTIME_DIRECTORY, "native-host.js");
const MCP_SERVER_SCRIPT = path.join(RUNTIME_DIRECTORY, "server.js");
const MCP_SERVER_LAUNCHER = path.join(INSTALL_DIRECTORY, "mcp-server");

/** @param {string[]} argv */
function parseArgs(argv) {
  /**
   * @type {{ browser: string, extensionId: string | undefined, userDataDir: string | undefined, uninstall: boolean }}
   */
  const options = {
    browser: "chrome",
    extensionId: undefined,
    userDataDir: undefined,
    uninstall: false,
  };
  // 参数写了但漏了值时要报错，不能悄悄装到默认目录
  let userDataDirGiven = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "install") continue;
    if (arg === "uninstall") options.uninstall = true;
    else if (arg === "--browser") options.browser = argv[++index];
    else if (arg === "--extension-id") options.extensionId = argv[++index];
    else if (arg === "--user-data-dir") {
      userDataDirGiven = true;
      options.userDataDir = argv[++index];
    } else if (arg.startsWith("--user-data-dir=")) {
      userDataDirGiven = true;
      options.userDataDir = arg.slice("--user-data-dir=".length);
    } else if (arg === "--uninstall") options.uninstall = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: xswitch-mcp install [options]

Options:
  --browser chrome|chromium|edge  Browser to register (default: chrome)
  --extension-id <id>            Installed extension ID (required for install)
  --user-data-dir <path>         Custom browser --user-data-dir
  --uninstall                    Remove the native host registration

Examples:
  npx --yes xswitch-mcp install --extension-id <extension-id>
  npx --yes xswitch-mcp install --extension-id <extension-id> --user-data-dir <path>
  npx --yes xswitch-mcp uninstall`);
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!['chrome', 'chromium', 'edge'].includes(options.browser)) {
    throw new Error(`Unsupported browser: ${options.browser}`);
  }
  if (!options.extensionId && !options.uninstall) {
    throw new Error("--extension-id is required for install");
  }
  if (options.extensionId && !/^[a-p]{32}$/.test(options.extensionId)) {
    throw new Error("extension-id must be a 32-character Chrome extension ID");
  }
  if (userDataDirGiven && !options.userDataDir) {
    throw new Error("--user-data-dir requires a non-empty path");
  }
  return options;
}

/**
 * @param {string} browser
 * @param {string | undefined} userDataDir
 */
function manifestLocation(browser, userDataDir) {
  if (process.env.XSWITCH_MCP_MANIFEST_PATH) {
    return path.resolve(process.env.XSWITCH_MCP_MANIFEST_PATH);
  }
  const customUserDataDirectory =
    userDataDir || process.env.XSWITCH_MCP_USER_DATA_DIR;
  if (customUserDataDirectory) {
    return path.join(
      path.resolve(customUserDataDirectory),
      "NativeMessagingHosts",
      `${HOST_NAME}.json`
    );
  }
  if (process.platform === "darwin") {
    /** @type {Record<string, string>} */
    const folders = {
      chrome: "Google/Chrome",
      chromium: "Chromium",
      edge: "Microsoft Edge",
    };
    return path.join(
      os.homedir(),
      "Library/Application Support",
      folders[browser],
      "NativeMessagingHosts",
      `${HOST_NAME}.json`
    );
  }
  if (process.platform === "linux") {
    /** @type {Record<string, string>} */
    const folders = {
      chrome: "google-chrome",
      chromium: "chromium",
      edge: "microsoft-edge",
    };
    return path.join(
      os.homedir(),
      ".config",
      folders[browser],
      "NativeMessagingHosts",
      `${HOST_NAME}.json`
    );
  }
  throw new Error(
    `The native-host installer currently supports macOS and Linux, not ${process.platform}`
  );
}

/** @param {string} value */
function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * 写一个启动脚本。优先用安装时的 Node；它被删掉或换了版本（nvm 等）后
 * 退回到常见位置的 node，而不是让桥接悄悄失效。浏览器启动 native host 时
 * PATH 很短，所以要补上 Homebrew 等目录。
 * @param {string} name
 * @param {string} script
 */
function writeLauncher(name, script) {
  const launcher = path.join(INSTALL_DIRECTORY, name);
  const reinstall = "npx --yes xswitch-mcp install --extension-id <extension-id>";
  fs.writeFileSync(
    launcher,
    [
      "#!/bin/sh",
      `NODE=${shellQuote(process.execPath)}`,
      'if [ ! -x "$NODE" ]; then',
      '  PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$PATH"',
      '  NODE="$(command -v node)" || {',
      `    echo ${shellQuote(`[xswitch-mcp] Node.js not found (installed with ${process.execPath}). Install Node.js 20+ and re-run: ${reinstall}`)} >&2`,
      "    exit 1",
      "  }",
      "fi",
      `exec "$NODE" ${shellQuote(script)} "$@"`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o700 }
  );
  fs.chmodSync(launcher, 0o700);
  return launcher;
}

function createLaunchers() {
  fs.mkdirSync(INSTALL_DIRECTORY, { recursive: true, mode: 0o700 });
  fs.chmodSync(INSTALL_DIRECTORY, 0o700);
  writeLauncher("mcp-server", MCP_SERVER_SCRIPT);
  return writeLauncher("native-host", NATIVE_HOST_SCRIPT);
}

function installRuntime() {
  const bundledDirectory = path.join(SCRIPT_DIRECTORY, "dist");
  const runtimeFiles = ["native-host.js", "server.js"];
  for (const file of runtimeFiles) {
    if (!fs.existsSync(path.join(bundledDirectory, file))) {
      throw new Error(
        `Missing bundled runtime: ${file}. Run "npm --prefix mcp run build" before installing.`
      );
    }
  }

  fs.mkdirSync(RUNTIME_DIRECTORY, { recursive: true, mode: 0o700 });
  fs.chmodSync(RUNTIME_DIRECTORY, 0o700);
  for (const file of runtimeFiles) {
    const target = path.join(RUNTIME_DIRECTORY, file);
    fs.copyFileSync(path.join(bundledDirectory, file), target);
    fs.chmodSync(target, 0o600);
  }
}

const options = parseArgs(process.argv.slice(2));
const manifestPath = manifestLocation(options.browser, options.userDataDir);

if (options.uninstall) {
  if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
  console.log(`Removed XSwitch native host for ${options.browser}.`);
  process.exit(0);
}

installRuntime();
const launcher = createLaunchers();
const manifest = {
  name: HOST_NAME,
  description: "Secure local bridge between XSwitch and its MCP server",
  path: launcher,
  type: "stdio",
  allowed_origins: [`chrome-extension://${options.extensionId}/`],
};
fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(`Installed XSwitch native host for ${options.browser}:`);
console.log(`  ${manifestPath}`);
console.log("\nMCP client configuration:");
console.log(
  JSON.stringify(
    {
      mcpServers: {
        xswitch: {
          command: MCP_SERVER_LAUNCHER,
          args: [],
        },
      },
    },
    null,
    2
  )
);
console.log("\nThe native bridge is ready. Add the configuration above to the current AI client, then verify the XSwitch MCP tools.");
