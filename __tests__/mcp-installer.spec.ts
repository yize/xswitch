import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const INSTALLER = path.resolve("mcp/install-host.js");
const EXTENSION_ID = "idkjhjggpffolpidfkikidcokdkdaogg";
const sandboxes: string[] = [];

function createSandbox(): string {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "xswitch-mcp-test-"));
  sandboxes.push(sandbox);
  return sandbox;
}

function runInstaller(
  args: string[],
  environment: Record<string, string>
) {
  return spawnSync(process.execPath, [INSTALLER, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      XSWITCH_MCP_MANIFEST_PATH: "",
      XSWITCH_MCP_USER_DATA_DIR: "",
      ...environment,
    },
  });
}

describe("XSwitch MCP installer", () => {
  beforeAll(() => {
    const result = spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["--prefix", "mcp", "run", "build"],
      { encoding: "utf8" }
    );
    expect(result.status, result.stderr).toBe(0);
  });

  afterEach(() => {
    for (const sandbox of sandboxes.splice(0)) {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("requires an explicit extension ID instead of using a stale default", () => {
    const result = spawnSync(process.execPath, [INSTALLER, "install"], {
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--extension-id is required for install");
  });

  it("installs and uninstalls inside a custom user data directory", () => {
    const sandbox = createSandbox();
    const installDirectory = path.join(sandbox, "runtime install");
    const userDataDirectory = path.join(sandbox, "Chrome Debug");
    const manifestPath = path.join(
      userDataDirectory,
      "NativeMessagingHosts",
      "com.xswitch.mcp.json"
    );

    const install = runInstaller(
      [
        "install",
        "--extension-id",
        EXTENSION_ID,
        "--user-data-dir",
        userDataDirectory,
      ],
      { XSWITCH_MCP_INSTALL_DIR: installDirectory }
    );

    expect(install.status, install.stderr).toBe(0);
    expect(install.stdout).toContain(manifestPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(manifest.path).toBe(path.join(installDirectory, "native-host"));
    // MCP 客户端配置指向安装目录里的启动脚本，而不是某个具体的 node 路径
    const serverLauncher = path.join(installDirectory, "mcp-server");
    expect(install.stdout).toContain(JSON.stringify(serverLauncher));
    for (const launcher of [manifest.path, serverLauncher]) {
      expect(fs.statSync(launcher).mode & 0o777).toBe(0o700);
    }
    expect(manifest.allowed_origins).toEqual([
      `chrome-extension://${EXTENSION_ID}/`,
    ]);

    const uninstall = runInstaller(
      ["uninstall", "--user-data-dir", userDataDirectory],
      { XSWITCH_MCP_INSTALL_DIR: installDirectory }
    );

    expect(uninstall.status, uninstall.stderr).toBe(0);
    expect(fs.existsSync(manifestPath)).toBe(false);
  });

  it("supports the --user-data-dir=<path> form", () => {
    const sandbox = createSandbox();
    const installDirectory = path.join(sandbox, "install");
    const userDataDirectory = path.join(sandbox, "Chrome Debug");
    const manifestPath = path.join(
      userDataDirectory,
      "NativeMessagingHosts",
      "com.xswitch.mcp.json"
    );

    const result = runInstaller(
      [
        "install",
        "--extension-id",
        EXTENSION_ID,
        `--user-data-dir=${userDataDirectory}`,
      ],
      { XSWITCH_MCP_INSTALL_DIR: installDirectory }
    );

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  it("supports XSWITCH_MCP_USER_DATA_DIR for automation", () => {
    const sandbox = createSandbox();
    const installDirectory = path.join(sandbox, "install");
    const userDataDirectory = path.join(sandbox, "Automated Chrome");
    const manifestPath = path.join(
      userDataDirectory,
      "NativeMessagingHosts",
      "com.xswitch.mcp.json"
    );

    const result = runInstaller(["install", "--extension-id", EXTENSION_ID], {
      XSWITCH_MCP_INSTALL_DIR: installDirectory,
      XSWITCH_MCP_USER_DATA_DIR: userDataDirectory,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  it("gives the exact manifest path override highest precedence", () => {
    const sandbox = createSandbox();
    const installDirectory = path.join(sandbox, "install");
    const userDataDirectory = path.join(sandbox, "Chrome Debug");
    const manifestPath = path.join(sandbox, "exact", "host.json");
    const userDataManifestPath = path.join(
      userDataDirectory,
      "NativeMessagingHosts",
      "com.xswitch.mcp.json"
    );

    const result = runInstaller(
      [
        "install",
        "--extension-id",
        EXTENSION_ID,
        "--user-data-dir",
        userDataDirectory,
      ],
      {
        XSWITCH_MCP_INSTALL_DIR: installDirectory,
        XSWITCH_MCP_MANIFEST_PATH: manifestPath,
      }
    );

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(userDataManifestPath)).toBe(false);
  });

  it("rejects an empty --user-data-dir value", () => {
    const sandbox = createSandbox();
    const result = runInstaller(
      ["install", "--extension-id", EXTENSION_ID, "--user-data-dir="],
      { XSWITCH_MCP_INSTALL_DIR: path.join(sandbox, "install") }
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "--user-data-dir requires a non-empty path"
    );
  });

  it("rejects --user-data-dir with a missing value instead of using the default", () => {
    const sandbox = createSandbox();
    const manifestPath = path.join(sandbox, "manifest.json");
    const result = runInstaller(
      ["install", "--extension-id", EXTENSION_ID, "--user-data-dir"],
      {
        XSWITCH_MCP_INSTALL_DIR: path.join(sandbox, "install"),
        XSWITCH_MCP_MANIFEST_PATH: manifestPath,
      }
    );

    expect(result.status).toBe(1);
    expect(fs.existsSync(manifestPath)).toBe(false);
  });

  it("launchers fall back to another node when the install-time one is gone", () => {
    const sandbox = createSandbox();
    const installDirectory = path.join(sandbox, "install");
    const install = runInstaller(
      ["install", "--extension-id", EXTENSION_ID],
      {
        XSWITCH_MCP_INSTALL_DIR: installDirectory,
        XSWITCH_MCP_MANIFEST_PATH: path.join(sandbox, "manifest.json"),
      }
    );
    expect(install.status, install.stderr).toBe(0);
    const launcher = path.join(installDirectory, "mcp-server");
    const script = fs
      .readFileSync(launcher, "utf8")
      .replace(/^NODE=.*$/m, "NODE='/nonexistent/node'")
      .replace(/^exec "\$NODE" .*$/m, `exec "$NODE" -e 'console.log("started")'`);
    fs.writeFileSync(launcher, script);
    fs.mkdirSync(path.join(sandbox, "bin"));
    fs.symlinkSync(process.execPath, path.join(sandbox, "bin", "node"));

    const found = spawnSync(launcher, [], {
      encoding: "utf8",
      env: { PATH: `${path.join(sandbox, "bin")}:/usr/bin:/bin`, HOME: sandbox },
    });
    expect(found.status, found.stderr).toBe(0);
    expect(found.stdout).toContain("started");

    // 启动脚本会补上 /usr/local/bin 等固定目录，有的机器（如 CI）那里真有 node。
    // 换成空目录，才能不依赖机器环境地测"到处都找不到"的情况
    const emptyDirectory = path.join(sandbox, "empty");
    fs.mkdirSync(emptyDirectory);
    const isolated = script.replace(
      "/opt/homebrew/bin:/usr/local/bin",
      emptyDirectory
    );
    expect(isolated).not.toBe(script);
    fs.writeFileSync(launcher, isolated);
    const missing = spawnSync(launcher, [], {
      encoding: "utf8",
      env: { PATH: emptyDirectory, HOME: sandbox },
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Node.js not found");
  });
});
