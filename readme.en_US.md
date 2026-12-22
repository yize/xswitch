<p align="center">
  <a href="https://chrome.google.com/webstore/detail/idkjhjggpffolpidfkikidcokdkdaogg">
    <img width="440" src="https://img.alicdn.com/tfs/TB1yll4lyqAXuNjy1XdXXaYcVXa-880-560.png">
  </a>
</p>

[中文版](./readme.md)

## XSwitch

[![Chrome version][badge-cws]][link-cws] [![Chrome version][badge-cws-count]][link-cws] [![CI][badge-ci]][link-ci] [![license][badge-license]][link-xswitch]

A [Chrome Extension][link-cws] for redirecting/forwarding request urls.

<a href="https://chrome.google.com/webstore/detail/idkjhjggpffolpidfkikidcokdkdaogg">
  <img src="https://img.alicdn.com/tfs/TB1SNbynC_I8KJjy0FoXXaFnVXa-1672-1018.png">
</a>

## Features

- [x] Redirect `request.url`
- [x] Global switch control
- [x] Disable browser cache
- [x] JSON comments
- [x] Rule suggestions
- [x] CORS (not for credentialed requests, see "Limits")
- [x] CORS & browser cache control
- [x] Rules Grouping; double-click a group name to rename it
- [x] Preview without deploying: run local dev-server code on a live page
- [x] Set or remove request and response headers
- [x] Limit a group to pages on specific domains
- [x] The panel shows why a rule did not take effect

## Usage

更多说明：[https://yuque.com/jiushen/blog/xswitch-readme](https://yuque.com/jiushen/blog/xswitch-readme)

Rules will be executed in order before all requests are initiated.

```js
{
  // proxyRules
  "proxy": [
    [
      "//alinw.alicdn.com/platform/daily-test/isDaily.js",
      "//alinw.alicdn.com/platform/daily-test/isDaily.json"
    ],
    // string replace, global mode
    [
      "alinw",
      "g"
    ]
    // replace all x.min to x
    [
      ".min",
      ""
    ],
    // use reg
    [
      "(.*)/platform/daily-test/(.*).js$",
      "http://127.0.0.1:3000/daily-test/$1.js"
    ],
    // replace to inline JavaScript
    [
      "https://alinw.alicdn.com/platform/daily-test/isDaily.js",
      "data:text/javascript,window.__isDaily = true;"
    ]
  ],
  // urls that want CORS
  "cors": [
    "cors.a.com",
    "(.*).b.com"
  ]
}
```

## Headers

`headers` sets or removes request and response headers on matching requests. `match` uses the same syntax as a proxy match (substring or regex); a `null` value removes the header.

```js
{
  "proxy": [
    ["https://api.example.com/", "http://127.0.0.1:4000/"]
  ],
  // browsers drop Authorization on cross-origin redirects; put it back on the target
  "headers": [
    {
      "match": "127.0.0.1:4000",
      "request": { "Authorization": "Bearer xxx" },
      "response": { "x-frame-options": null }
    }
  ]
}
```

Header values are stored in plain text in the extension's local storage; do not put long-lived secrets there.

## Limit a group to specific pages

Add `pages` to a group and its proxy, CORS and header rules only affect requests made by pages on those domains (subdomains included), leaving every other site alone.

```js
{
  "pages": ["app.example.com"],
  "proxy": [
    ["https://cdn.example.com/app.js", "http://127.0.0.1:3000/app.js"]
  ]
}
```

Pages opened directly from the address bar have no initiating page, so groups with `pages` do not affect those navigations.

## Limits

Rules are executed by the browser's native `declarativeNetRequest` engine, which brings these constraints:

- Regexes use RE2 syntax: no lookahead, lookbehind or backreferences. An unsupported rule is skipped on its own and the rest still apply
- A rewritten URL is matched against the rules again. Plain-string rules such as `a.js` → `a.json` are handled so they apply once; a regex rule whose output still matches itself is skipped with a warning
- WebSocket connections cannot be redirected
- Credentialed cross-origin requests (`withCredentials` / `credentials: "include"`) cannot be allowed through `cors`; "Preview without deploying" below avoids cross-origin requests altogether
- A preflight that returns a non-2xx status cannot be fixed; request methods and response bodies cannot be changed
- After a redirect to another domain, cookies of the original domain are not sent and the browser drops `Authorization` (use `headers` to restore it)
- "Clear cache" only triggers when a request hits a rule, and only clears the site of that request and the sites rules redirect to; other sites keep their cache
- Chinese (non-ASCII) domains and paths in plain-string matches are converted to their encoded URL form automatically; in a regex, write the encoded form (e.g. `%E4%B8%AD`) or the rule is skipped
- Only the matched part of a URL is replaced. When the replacement is a full address (with a scheme) and the match is only part of the URL, everything up to and including the match is replaced and the rest (such as `?v=1`) is kept

## Preview without deploying: run local code on a live page

Seeing a change in the real environment normally means deploying it first. A `dev` mapping makes a deployed page load its front-end code from your local dev server (Vite and similar): the origin, session and data are the live ones, the code is local, and saving a file hot-reloads the page.

```js
{
  "dev": [
    {
      "page": "https://app.example.com", // deployed page; only the origin is used
      "server": "http://localhost:5173/" // local dev server, including the app's base path
    }
  ]
}
```

Type `dev` in the editor to insert the snippet. Start the dev server and reload the live page. In the page, `window.__xswitch_dev__.status` is `ready` when local code is running; on `error`, `window.__xswitch_dev__.error` holds the reason.

Each mapping:

- replaces the deployed entry script with a loader that replays the module scripts of the dev server's `index.html` in order (HMR client, framework preamble, app entry), so it is framework-agnostic
- replaces the deployed stylesheets with an empty one so they do not stack with local styles
- forwards dev-only paths such as `/src`, `/@vite` and `/node_modules` on the live origin to the dev server
- adds CORS headers to dev server responses (for that page only)
- removes the page's `Content-Security-Policy` response header

Optional fields:

| Field | Meaning | Default |
| --- | --- | --- |
| `entry` | Path regex (starting with `/`) of the deployed entry script | `.js` files in any `assets/` directory |
| `styles` | Path regex of deployed stylesheets to replace with an empty one | `.css` files in any `assets/` directory |

Notes:

- Only front-end assets are replaced; server-rendered HTML and backend behaviour still come from the deployed site
- The first time a live page reaches a local address, Chrome may ask for "local network access"; allow it once
- A CSP declared through a `<meta>` tag cannot be removed
- Verified with Vite 8 vanilla, Vue and React projects; other build tools are untested

## Configure rules with AI through MCP

XSwitch includes a local `stdio` MCP server and communicates securely with the extension through Chrome Native Messaging. Rules and messages stay on the local machine, and regular web pages cannot access the rule-management API.

First-time setup does not require a manual source checkout or terminal commands. Open XSwitch settings, copy the setup prompt, and send it to an AI client with local terminal access, such as Codex or Claude Code. The prompt includes the current extension ID and instructs the AI to install the native bridge, configure its own MCP client, and verify the connection. The AI only asks for one final action when the client must restart to load the new MCP server.

MCP is enabled by default and can be disconnected from the settings page at any time. The server exposes these tools:

- `get_xswitch_state` reads the extension state, options, and every rule group.
- `upsert_xswitch_rule_group` creates or partially updates a group: proxy rules, CORS patterns, header rules, page scope, and dev mappings.
- `map_xswitch_dev_server` maps a live page to a local dev server (see "Preview without deploying"); calling it again updates the mapping, and `enabled: false` turns it off.
- `delete_xswitch_rule_group` deletes a non-default group.
- `set_xswitch_enabled` enables or disables all XSwitch rules.
- `set_xswitch_options` updates the global cache-clearing and CORS options.
- `list_xswitch_backups` lists recent local rollback snapshots.
- `restore_xswitch_backup` restores a snapshot, or undoes the latest MCP change when no backup ID is provided.

Write responses include `rule_status`: whether the browser actually accepted the rules, how many are active, and which rules were skipped and why (for example an unsupported regex). If the browser rejects the whole rule set, the write is rolled back and an error is returned.

Several AI sessions can stay open and take turns using XSwitch automatically: a session holds the connection only while it is calling a tool, hands it over to a waiting session as soon as the call ends, and releases it after 5 idle seconds. If calls keep reporting that another session is using XSwitch, that session still runs bridge 0.5.0 or older, which holds the connection until the session closes; upgrade, then reopen that session.

Every MCP write saves a complete snapshot in the extension before changing data. Failed writes or validation are rolled back automatically, while the 10 most recent successful snapshots are retained. Backup contents are never returned by the listing tool or sent off the local machine.

If AI changes the group you are editing while the popup is open, the popup merges both sets of changes when it saves. When both sides changed the same lines, the popup asks which version to keep instead of silently overwriting either one.

Developers can still install or remove the native bridge manually:

```bash
npm install
npm run mcp:install-host -- --extension-id <extension-id>
npm run mcp:install-host -- --uninstall
```

Requirements: macOS or Linux and Node.js 20+. Pass `--browser edge` or `--browser chromium` when applicable.

## License

[MIT](https://opensource.org/licenses/MIT) © [yize.shc](https://www.yuque.com/jiushen)

[link-xswitch]: https://github.com/yize/xswitch
[link-cws]: https://chrome.google.com/webstore/detail/xswitch/idkjhjggpffolpidfkikidcokdkdaogg
[link-me]: https://github.com/Microsoft/monaco-editor
[link-ci]: https://github.com/yize/xswitch/actions/workflows/ci.yml
[badge-ci]: https://github.com/yize/xswitch/actions/workflows/ci.yml/badge.svg
[badge-license]: https://img.shields.io/github/license/yize/xswitch.svg
[badge-cws]: https://img.shields.io/chrome-web-store/v/idkjhjggpffolpidfkikidcokdkdaogg.svg?label=chrome
[badge-cws-count]: https://img.shields.io/chrome-web-store/users/idkjhjggpffolpidfkikidcokdkdaogg.svg
