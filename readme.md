<p align="center">
  <a href="https://chrome.google.com/webstore/detail/idkjhjggpffolpidfkikidcokdkdaogg">
    <img width="440" src="https://img.alicdn.com/tfs/TB1yll4lyqAXuNjy1XdXXaYcVXa-880-560.png">
  </a>
</p>

[English](./readme.en_US.md)

## XSwitch

[![Chrome version][badge-cws]][link-cws] [![Chrome version][badge-cws-count]][link-cws] [![CI][badge-ci]][link-ci] [![license][badge-license]][link-xswitch]

一个用来做请求链接转发的 [Chrome 浏览器插件][link-cws]，因为采用的是浏览器原生 `API`，安全性和性能能得到保障。

[![XSwitch-intro](https://cdn.nlark.com/yuque/0/2018/png/137701/1536999137086-9377abf2-ac97-4ccf-ae71-de178bf7238a.png)](https://www.youtube.com/watch?v=--gQM3ysCzc)

[优酷视频介绍](https://v.youku.com/v_show/id_XMzgyNDgwODAwNA==.html)

## 功能

- [x] 请求地址转发
- [x] 全局插件启用开关
- [x] 可禁用浏览器缓存
- [x] 采用 [jsonc](https://komkom.github.io/) 以支持在转发规则中写注释
- [x] 可以使用 Monaco Editor（VSCode）中的部分快捷键，比如通过 `⌘K` `⌘F` 组合键可以实现格式化 JSON 的功能 
- [x] 自动补全
- [x] 支持 CORS（不含带凭证的请求，见下方“限制”）
- [x] 跨域和缓存禁用键（右键点击浏览器工具栏的 XSwitch 插件图标 - 设置）
- [x] 分组规则，双击分组名可重命名
- [x] 免部署预览：让线上页面直接运行本地 dev server 的代码
- [x] 为请求和响应设置、删除请求头
- [x] 让一个分组只对指定域名的页面生效
- [x] 规则没有生效（包括规则文本有语法错误）时，在面板右上角给出具体原因

## 用法

所有的规则，会按照定义的顺序从前往后执行，即使匹配到了规则，也会继续往下匹配，直到最后一条启用的规则。

浏览器只替换地址里匹配到的那一段。如果替换目标是带协议的完整地址（如 `http://127.0.0.1:3000/app.js`）而匹配串只是地址的一部分（如 `/static/app.js`），会把匹配串连同它前面的部分一起换掉，匹配串之后的部分（如 `?v=1`）保留。

**小提示：把 `HTTPS` 的链接转发到 `http://127.0.0.1` 下，浏览器不会出安全提示。习惯用 `localhost` 的同学，可以尝试下这个。**

```js
{
  // 转发规则
  "proxy": [
    [
      "//alinw.alicdn.com/platform/daily-test/isDaily.js", // 匹配 URL
      "//alinw.alicdn.com/platform/daily-test/isDaily.json" // 替换成这个 URL
    ],
    // 字符串替换，会全局匹配
    [
      "alinw",
      "g"
    ]
    // 把链接里所有的 .min 替换掉
    // [
    //   ".min",
    //   ""
    // ],
    // 正则
    // [
    //   "(.*)/platform/daily-test/(.*).js$",
    //   "http://127.0.0.1:3000/daily-test/$1.js"
    // ],
    // 直接转换成 inline 模式的 JavaScript
    // [
    //   "https://alinw.alicdn.com/platform/daily-test/isDaily.js",
    //   "data:text/javascript,window.__isDaily = true;"
    // ]
  ],
  // 希望开启 CORS 跨域的链接
  "cors": [
    "cors.a.com",
    "(.*).b.com"
  ]
}
```

按上面的规则：

- 访问 [https://alinw.alicdn.com/platform/daily-test/isDaily.js](https://alinw.alicdn.com/platform/daily-test/isDaily.js)
- 最终, 你的 URL 会被改写成 [https://<b>g.alicdn.com</b>/platform/daily-test/isDaily.<b>json</b>](https://g.alicdn.com/platform/daily-test/isDaily.json)

更多说明：[https://yuque.com/jiushen/blog/xswitch-readme](https://yuque.com/jiushen/blog/xswitch-readme)

## 请求头

`headers` 可以为匹配到的请求设置或删除请求头、响应头。`match` 的写法和转发规则的匹配串一样（子串或正则），值写 `null` 表示删除。

```js
{
  "proxy": [
    ["https://api.example.com/", "http://127.0.0.1:4000/"]
  ],
  // 浏览器在跨域重定向后会丢弃 Authorization，这里给转发目标补回去
  "headers": [
    {
      "match": "127.0.0.1:4000",
      "request": { "Authorization": "Bearer xxx" },
      "response": { "x-frame-options": null }
    }
  ]
}
```

请求头的值以明文保存在扩展的本地存储里，不要写入长期有效的敏感凭证。

## 只对指定页面生效

在分组里加上 `pages`，这个分组的转发、CORS、请求头规则就只对这些域名（含子域名）的页面发出的请求生效，不会影响其他网站。

```js
{
  "pages": ["app.example.com"],
  "proxy": [
    ["https://cdn.example.com/app.js", "http://127.0.0.1:3000/app.js"]
  ]
}
```

直接在地址栏打开的页面没有“发起页面”，不受带 `pages` 的分组影响。

## 限制

规则由浏览器原生的 `declarativeNetRequest` 执行，以下情况做不到或有约束：

- 正则使用 RE2 语法，不支持前瞻、后顾和反向引用；不支持的规则会被单独跳过，其余规则照常生效
- 纯字符串匹配串里的中文域名、中文路径会自动转换成地址里的编码形式；正则里不能直接写中文，要写成编码形式（如 `%E4%B8%AD`），否则这条规则会被单独跳过
- 替换后的地址会重新参与匹配。纯字符串规则（如 `a.js` → `a.json`）已自动处理为只替换一次；正则规则如果替换结果仍命中自身，会被跳过并提示
- WebSocket 连接不能被转发
- 带凭证（`withCredentials` / `credentials: "include"`）的跨域请求无法通过 `cors` 放行；用下面的“免部署预览”可以避开跨域
- 预检请求返回非 2xx 时无法修正；请求方法和响应内容不能修改
- 转发到其他域名后，原域名的 Cookie 不会带过去，`Authorization` 也会被浏览器丢弃（可用 `headers` 补回）
- “清除缓存”只在请求命中规则时触发，只清命中请求所在的站点和规则的目标站点，不影响其他网站

## 免部署预览：在线上页面运行本地代码

开发时想看到改动在真实环境里的效果，通常要先部署。`dev` 映射可以让线上页面直接加载本地 dev server（Vite 等）的代码：域名、登录态和数据都是线上的，前端代码是本地的，保存后热更新，不需要部署。

```js
{
  "dev": [
    {
      "page": "https://app.example.com", // 线上页面，只取 origin
      "server": "http://localhost:5173/" // 本地 dev server，带上应用的 base 路径
    }
  ]
}
```

在编辑器里输入 `dev` 可以快速插入。启动本地 dev server 后刷新线上页面即可；页面里的 `window.__xswitch_dev__.status` 为 `ready` 表示正在运行本地代码，为 `error` 时 `window.__xswitch_dev__.error` 会给出原因。

一条映射会自动完成这些事：

- 把线上入口脚本换成加载器，按顺序重放 dev server `index.html` 里的模块脚本（HMR 客户端、框架预置脚本、应用入口），因此不依赖具体框架
- 把线上样式表换成空样式表，避免和本地样式叠加
- 把线上域名下的 `/src`、`/@vite`、`/node_modules` 等开发路径转到 dev server
- 为 dev server 的响应补上 CORS 头（仅对该页面生效）
- 去掉该页面的 `Content-Security-Policy` 响应头

可选项：

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `entry` | 线上入口脚本的路径正则（以 `/` 开头） | 任意 `assets/` 目录下的 `.js` |
| `styles` | 需要换成空样式表的线上样式表路径正则 | 任意 `assets/` 目录下的 `.css` |

注意：

- 只替换前端资源，服务端渲染的 HTML 和后端逻辑仍然来自线上
- 线上页面首次访问本地地址时，Chrome 可能弹出“本地网络访问”授权，需要允许一次
- 通过 `<meta>` 标签声明的 CSP 无法移除
- 已在 Vite 8 的原生、Vue、React 项目上验证，其他构建工具未验证

## 通过 MCP 使用 AI 配置规则

XSwitch 内置本地 `stdio` MCP Server，并通过 Chrome Native Messaging 与扩展安全通信。规则和通信都保留在本机，普通网页不能调用规则读写接口。

首次使用不需要手动 checkout 仓库或执行终端命令：打开 XSwitch 设置页，复制“配置 Prompt”并发送给具备本地终端权限的 Codex、Claude Code 等 AI 客户端。Prompt 已包含当前扩展 ID，并要求 AI 自动完成本机桥接安装、客户端 MCP 配置和连通性验证。只有客户端必须重启才能加载新 MCP 时，AI 才会提示这一个动作。

MCP 默认开启，可在设置页随时断开。它提供以下工具：

- `get_xswitch_state`：读取开关、选项和全部规则分组
- `upsert_xswitch_rule_group`：增量新增或修改分组、转发规则、CORS 匹配项、请求头规则、生效页面和 dev 映射
- `map_xswitch_dev_server`：把线上页面映射到本地 dev server（见上文“免部署预览”），重复调用即更新，`enabled: false` 停用
- `delete_xswitch_rule_group`：删除非默认分组
- `set_xswitch_enabled`：启用或停用全部 XSwitch 规则
- `set_xswitch_options`：修改清除缓存和 CORS 全局选项
- `list_xswitch_backups`：查看最近的本机回滚快照
- `restore_xswitch_backup`：恢复指定快照；省略备份 ID 时撤销最近一次 MCP 修改

写操作的返回值带有 `rule_status`：规则是否真的被浏览器接受、当前生效的规则条数，以及被跳过的规则和原因（例如使用了浏览器不支持的正则写法）。整批规则被浏览器拒绝时，写入会自动回滚并返回错误。

可以同时开着多个 AI 会话，它们会自动轮流使用 XSwitch：只有调用工具时才占用连接，用完就让给正在等的会话，闲置 5 秒也会让出。如果一直提示被占用，说明有会话还在用 0.5.0 或更早的桥接（会占用到会话关闭），升级后重开那个会话即可。

所有 MCP 写操作都会先在扩展本地保存完整快照。写入或校验失败时会自动恢复；成功写入后保留最近 10 份历史。备份内容不会通过列表工具返回，也不会离开本机。

面板开着时 AI 改了你正在编辑的分组，面板会把双方的改动合在一起保存；双方改的是同一处时，面板会提示你选择保留哪一份，不会悄悄覆盖。

开发者仍可手动安装或卸载本机桥接：

```bash
npm install
npm run mcp:install-host -- --extension-id <扩展ID>
npm run mcp:install-host -- --uninstall
```

要求：macOS 或 Linux、Node.js 20+。Edge 或 Chromium 用户可额外传入 `--browser edge` 或 `--browser chromium`。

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
