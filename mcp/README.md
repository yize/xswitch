# xswitch-mcp

Install the local bridge that lets MCP clients safely read and update XSwitch rules.

```bash
npx --yes xswitch-mcp install --extension-id <your-extension-id>
```

The installer copies a self-contained runtime to `~/.xswitch/runtime` and registers
the Native Messaging host for Chrome. A source checkout is not required.

It prints the MCP client configuration: the command is the `~/.xswitch/mcp-server`
launcher, with no arguments. The launchers use the Node.js that ran the installer and
fall back to `node` from Homebrew or `PATH` if that one is removed later.

If Chrome is launched with a custom `--user-data-dir`, pass the same directory to
the installer. Chrome looks for per-user Native Messaging manifests inside that
data directory rather than its default application support directory.

```bash
npx --yes xswitch-mcp install \
  --extension-id <your-extension-id> \
  --user-data-dir "/path/to/chrome-user-data"
```

The manifest is written to
`<user-data-dir>/NativeMessagingHosts/com.xswitch.mcp.json`. Pass the user data
root itself, not a profile directory such as `Default` or `Profile 1`.

For automation, `XSWITCH_MCP_USER_DATA_DIR` provides the same setting.
`XSWITCH_MCP_MANIFEST_PATH` remains available as an exact manifest path override
and takes precedence over both the CLI option and the user data directory
environment variable.

`map_xswitch_dev_server` makes a deployed page load its front-end code from a
local dev server, so edits appear on the real origin with hot reload and without
deploying. Write responses include `rule_status`, which reports whether the
browser accepted the rules and which ones were skipped and why.

Several AI sessions can stay open and take turns automatically. A server holds the
connection only while a tool call is running, hands it over to a waiting session as
soon as the call ends, and releases it after 5 idle seconds. A call waits up to 15
seconds for its turn. Version 0.5.0 and older hold the connection until the session
closes, so close or upgrade those sessions if calls keep reporting that XSwitch is in
use.

Every write creates a local snapshot in the XSwitch extension first. Failed writes
are rolled back automatically, and MCP clients can list or restore the 10 most
recent snapshots with `list_xswitch_backups` and `restore_xswitch_backup`.

To remove the Chrome registration:

```bash
npx --yes xswitch-mcp uninstall
```

Use the same `--user-data-dir` option when removing a registration from a custom
browser data directory.
