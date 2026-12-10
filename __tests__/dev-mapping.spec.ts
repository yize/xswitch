import {
  DEFAULT_DEV_ENTRY,
  DEFAULT_DEV_STYLES,
  DEV_EMPTY_STYLESHEET_URL,
  buildDevLoaderSource,
  buildDevLoaderUrl,
  generateDevRules,
  normalizeDevMapping,
} from "../src/dev-mapping";

describe("normalizeDevMapping", () => {
  test("keeps only the page origin and normalizes the server base path", () => {
    const m = normalizeDevMapping({
      page: "https://app.example.com/some/page?x=1",
      server: "http://localhost:5173/static/dist",
    });
    expect(m.pageOrigin).toBe("https://app.example.com");
    expect(m.pageHost).toBe("app.example.com");
    expect(m.serverOrigin).toBe("http://localhost:5173");
    expect(m.serverBase).toBe("/static/dist/");
    expect(m.server).toBe("http://localhost:5173/static/dist/");
    expect(m.entry).toBe(DEFAULT_DEV_ENTRY);
    expect(m.styles).toBe(DEFAULT_DEV_STYLES);
  });

  test("rejects invalid input with the offending field in the message", () => {
    expect(() => normalizeDevMapping(null)).toThrow("page, server");
    expect(() =>
      normalizeDevMapping({ page: "nope", server: "http://localhost:5173" })
    ).toThrow("dev.page");
    expect(() =>
      normalizeDevMapping({ page: "https://a.com", server: "ws://localhost:1" })
    ).toThrow("dev.server");
    expect(() =>
      normalizeDevMapping({
        page: "https://a.com",
        server: "http://localhost:1",
        entry: "assets/x.js",
      })
    ).toThrow("dev.entry");
    expect(() =>
      normalizeDevMapping({
        page: "https://a.com",
        server: "http://localhost:1",
        styles: "/(",
      })
    ).toThrow("dev.styles");
    expect(() =>
      normalizeDevMapping({
        page: "http://localhost:5173/a",
        server: "http://localhost:5173/",
      })
    ).toThrow("同一个 origin");
  });
});

describe("generateDevRules", () => {
  const rules = generateDevRules([
    { page: "https://app.example.com", server: "http://localhost:5173/" },
  ]);
  const [entry, styles, devPaths, cors, csp] = rules;
  const matches = (rule: chrome.declarativeNetRequest.Rule, url: string) =>
    new RegExp(rule.condition.regexFilter!).test(url);

  test("expands one mapping into five rules with stable ids", () => {
    expect(rules.map((rule) => rule.id)).toEqual([5000, 5001, 5002, 5003, 5004]);
    expect(rules.every((rule) => rule.priority === 2)).toBe(true);
  });

  test("redirects the deployed entry script to the loader", () => {
    expect(entry.action.type).toBe("redirect");
    expect(entry.action.redirect!.url).toBe(
      buildDevLoaderUrl("http://localhost:5173/")
    );
    expect(entry.condition.resourceTypes).toEqual(["script"]);
    expect(matches(entry, "https://app.example.com/assets/index-CsUDhMuy.js")).toBe(true);
    expect(
      matches(entry, "https://app.example.com/static/dist/assets/index-abc.js")
    ).toBe(true);
    expect(matches(entry, "https://app.example.com/api/data.js")).toBe(false);
    expect(matches(entry, "https://other.example.com/assets/index-abc.js")).toBe(false);
  });

  test("replaces deployed stylesheets with an empty one instead of blocking them", () => {
    // block 会在页面控制台留下 net::ERR_BLOCKED_BY_CLIENT，并让 <link> 触发 error
    expect(styles.action.type).toBe("redirect");
    expect(styles.action.redirect?.url).toBe(DEV_EMPTY_STYLESHEET_URL);
    expect(DEV_EMPTY_STYLESHEET_URL.startsWith("data:text/css")).toBe(true);
    expect(styles.condition.resourceTypes).toEqual(["stylesheet"]);
    expect(matches(styles, "https://app.example.com/assets/index-abc.css")).toBe(true);
    expect(matches(styles, "https://app.example.com/assets/index-abc.js")).toBe(false);
  });

  test("forwards dev-only asset paths to the dev server, never navigations or XHR", () => {
    expect(devPaths.action.redirect!.regexSubstitution).toBe(
      "http://localhost:5173/\\1"
    );
    expect(matches(devPaths, "https://app.example.com/src/assets/hero.png")).toBe(true);
    expect(matches(devPaths, "https://app.example.com/@vite/client")).toBe(true);
    expect(matches(devPaths, "https://app.example.com/api/src/list")).toBe(false);
    expect(devPaths.condition.resourceTypes).not.toContain("main_frame");
    expect(devPaths.condition.resourceTypes).not.toContain("xmlhttprequest");
  });

  test("adds CORS headers for the dev server on every sub-resource type, scoped to the page", () => {
    expect(cors.action.type).toBe("modifyHeaders");
    expect(cors.condition.initiatorDomains).toEqual(["app.example.com"]);
    expect(cors.condition.resourceTypes).toEqual(
      expect.arrayContaining(["script", "stylesheet", "xmlhttprequest", "image"])
    );
    expect(matches(cors, "http://localhost:5173/src/main.ts")).toBe(true);
    expect(matches(cors, "http://localhost:51730/src/main.ts")).toBe(false);
  });

  test("strips CSP headers only from the page's documents", () => {
    expect(csp.condition.resourceTypes).toEqual(["main_frame", "sub_frame"]);
    expect(csp.action.responseHeaders!.map((h) => h.header)).toEqual([
      "content-security-policy",
      "content-security-policy-report-only",
    ]);
  });

  test("honours a dev server base path and custom entry/styles patterns", () => {
    const [customEntry, customStyles, customPaths] = generateDevRules([
      {
        page: "https://dataanalyst.example",
        server: "http://127.0.0.1:5198/static/dist/",
        entry: "/static/dist/assets/index-[\\w-]+\\.js",
        styles: "/static/dist/assets/index-[\\w-]+\\.css",
      },
    ]);
    expect(
      matches(customEntry, "https://dataanalyst.example/static/dist/assets/index-a_b-1.js")
    ).toBe(true);
    expect(
      matches(customEntry, "https://dataanalyst.example/static/dist/assets/chunk-1.js")
    ).toBe(false);
    expect(
      matches(customStyles, "https://dataanalyst.example/static/dist/assets/index-x.css")
    ).toBe(true);
    expect(customPaths.action.redirect!.regexSubstitution).toBe(
      "http://127.0.0.1:5198/static/dist/\\1"
    );
    expect(
      matches(customPaths, "https://dataanalyst.example/static/dist/src/a.png")
    ).toBe(true);
    expect(matches(customPaths, "https://dataanalyst.example/src/a.png")).toBe(false);
  });

  test("skips invalid mappings and reports why, keeping the valid ones", () => {
    const skipped: Array<{ kind: "dev"; index: number; reason: string }> = [];
    const result = generateDevRules(
      [
        { page: "not a url", server: "http://localhost:5173" },
        { page: "https://b.example", server: "http://localhost:5174" },
      ],
      skipped
    );
    expect(result).toHaveLength(5);
    expect(result[0].id).toBe(5005);
    expect(skipped).toEqual([
      { kind: "dev", index: 0, reason: expect.stringContaining("dev.page") },
    ]);
    expect(generateDevRules(undefined)).toEqual([]);
  });
});

describe("dev loader", () => {
  test("is syntactically valid and embeds the server URL", () => {
    const source = buildDevLoaderSource("http://localhost:5173/static/dist/");
    expect(source).toContain('"http://localhost:5173/static/dist/"');
    expect(source).toContain('"http://localhost:5173"');
    // 加载器以模块脚本运行（顶层 await）；包进 async 函数做语法检查
    expect(() => new Function(`return (async () => {${source}})`)).not.toThrow();
  });

  test("is delivered as a data: URL without raw backslashes or dollar refs", () => {
    const url = buildDevLoaderUrl("http://localhost:5173/");
    expect(url.startsWith("data:text/javascript")).toBe(true);
    expect(url).not.toContain("\\");
    expect(decodeURIComponent(url.split(",")[1])).toBe(
      buildDevLoaderSource("http://localhost:5173/")
    );
  });
});
