import { afterEach, vi } from 'vitest';
import {
  buildGuardedLiteralRedirect,
  createRedirectResolver,
  createRequestMatcher,
  generateProxyRules,
  generateCorsRules,
  generateHeaderRules,
  isSelfMatchingRule,
  normalizeHeaderRule,
  resolvePageHosts,
} from '../src/declarative-net-request';
import { updateDeclarativeNetRequestRules } from '../src/dynamic-rules';

describe('generateProxyRules', () => {
  test('plain string rule is escaped to a literal regexFilter', () => {
    const rules = generateProxyRules({
      proxy: [['g.alicdn.com', 'alinw.alicdn.com?t=2']],
    });
    expect(rules.length).toBe(1);
    expect(rules[0].condition.regexFilter).toBe('g\\.alicdn\\.com');
    // 替换目标是字面量模板，点号不转义
    expect(rules[0].action.redirect!.regexSubstitution).toBe(
      'alinw.alicdn.com?t=2'
    );
    expect(rules[0].action.type).toBe('redirect');
  });

  test('regex rule passes through and $N becomes \\N', () => {
    const rules = generateProxyRules({
      proxy: [['(.*)/path1/path2/(.*)', 'http://127.0.0.1:3000/$2']],
    });
    expect(rules[0].condition.regexFilter).toBe('(.*)/path1/path2/(.*)');
    expect(rules[0].action.redirect!.regexSubstitution).toBe(
      'http://127.0.0.1:3000/\\2'
    );
  });

  test('?? combo-loader token is escaped in regex rules', () => {
    const rules = generateProxyRules({
      proxy: [['(.*)g.alicdn.com/??(.*)', '$1alinw.alicdn.com/??$2']],
    });
    expect(rules[0].condition.regexFilter).toBe(
      '(.*)g.alicdn.com/\\?\\?(.*)'
    );
    // 目标里的 ?? 保持字面量
    expect(rules[0].action.redirect!.regexSubstitution).toBe(
      '\\1alinw.alicdn.com/??\\2'
    );
  });

  test('rule without a string target is ignored', () => {
    const rules = generateProxyRules({
      // @ts-expect-error - 故意构造非法规则
      proxy: [['g.alicdn.com'], ['g.alicdn.com', {}], ['good.com', 'local.com']],
    });
    expect(rules.length).toBe(1);
    expect(rules[0].condition.regexFilter).toBe('good\\.com');
  });

  test('an invalid regex rule is skipped, valid rules still apply', () => {
    const rules = generateProxyRules({
      proxy: [
        ['(', 'x'],
        ['good.com', 'local.com'],
      ],
    });
    expect(rules.length).toBe(1);
    expect(rules[0].condition.regexFilter).toBe('good\\.com');
  });

  test('skipped rules are reported with their index and pattern', () => {
    const skipped: any[] = [];
    generateProxyRules(
      {
        proxy: [
          ['good.com', 'local.com'],
          ['(', 'x'],
        ],
      },
      skipped
    );
    expect(skipped).toEqual([
      { kind: 'proxy', index: 1, pattern: '(', reason: expect.any(String) },
    ]);
  });

  test('empty proxy produces no rules', () => {
    expect(generateProxyRules({}).length).toBe(0);
    expect(generateProxyRules({ proxy: [] }).length).toBe(0);
  });
});

describe('generateCorsRules', () => {
  test('generates a modifyHeaders rule per domain', () => {
    const rules = generateCorsRules({ cors: ['a.com', 'b.com'] });
    expect(rules.length).toBe(2);
    expect(rules[0].action.type).toBe('modifyHeaders');
    expect(rules[0].condition.urlFilter).toBe('||a.com');
    expect(rules[0].id).toBeGreaterThanOrEqual(1000);
  });

  test('covers scripts, stylesheets and fonts, not only XHR', () => {
    // 带 crossorigin 的 <script>/<link> 与模块脚本同样走 CORS 校验
    const [rule] = generateCorsRules({ cors: ['127.0.0.1:3000'] });
    expect(rule.condition.resourceTypes).toEqual(
      expect.arrayContaining(['script', 'stylesheet', 'font', 'xmlhttprequest'])
    );
    expect(rule.condition.resourceTypes).not.toContain('main_frame');
  });

  test('empty cors produces no rules', () => {
    expect(generateCorsRules({}).length).toBe(0);
    expect(generateCorsRules({ cors: [] }).length).toBe(0);
  });
});

// 模拟浏览器：每次重定向后用新地址重新匹配同一条规则，直到不再命中
function followRedirects(
  rule: chrome.declarativeNetRequest.Rule,
  url: string,
  limit = 10
): { url: string; hops: number } {
  const regex = new RegExp(rule.condition.regexFilter!, 'i');
  const replacement = rule.action
    .redirect!.regexSubstitution!.replace(/\$/g, '$$$$')
    .replace(/\\(\d)/g, '$$$1')
    .replace(/\\\\/g, '\\');
  let hops = 0;
  while (regex.test(url) && hops < limit) {
    url = url.replace(regex, replacement);
    hops += 1;
  }
  return { url, hops };
}

describe('self-matching rules', () => {
  test('detects literal and regex rules whose output still matches', () => {
    expect(isSelfMatchingRule('a.js', 'a.json')).toBe(true);
    expect(isSelfMatchingRule('alinw', 'g')).toBe(false);
    expect(isSelfMatchingRule('https://a.com/(.*)', 'https://a.com/dev/$1')).toBe(true);
    expect(
      isSelfMatchingRule('(.*)/path1/path2/(.*)', 'http://127.0.0.1:3000/$2')
    ).toBe(false);
  });

  test('a rule whose output matches again but no longer changes is not a loop', () => {
    // 把多个变体统一指向其中一个：再次命中时改写结果不变，浏览器不会循环
    expect(isSelfMatchingRule('a.com/(x|y)/z', 'a.com/x/z')).toBe(false);
    expect(isSelfMatchingRule('a.com/x', 'a.com/x')).toBe(false);
    expect(
      generateProxyRules({ proxy: [['a.com/(x|y)/z', 'a.com/x/z']] })
    ).toHaveLength(1);
  });

  test('a literal rule whose target extends the match is applied exactly once', () => {
    // readme 的第一个示例：isDaily.js -> isDaily.json
    const [rule] = generateProxyRules({
      proxy: [['//cdn.example.com/isDaily.js', '//cdn.example.com/isDaily.json']],
    });
    expect(followRedirects(rule, 'https://cdn.example.com/isDaily.js')).toEqual({
      url: 'https://cdn.example.com/isDaily.json',
      hops: 1,
    });
    expect(
      followRedirects(rule, 'https://cdn.example.com/isDaily.js?v=1')
    ).toEqual({ url: 'https://cdn.example.com/isDaily.json?v=1', hops: 1 });
    // 已经是目标地址的请求不再被改写
    expect(followRedirects(rule, 'https://cdn.example.com/isDaily.json').hops).toBe(0);
  });

  test('a literal rule whose target prefixes the match is applied exactly once', () => {
    const [rule] = generateProxyRules({ proxy: [['/api/', '/dev/api/']] });
    expect(followRedirects(rule, 'https://a.com/api/users')).toEqual({
      url: 'https://a.com/dev/api/users',
      hops: 1,
    });
    expect(followRedirects(rule, 'https://a.com/dev/api/users').hops).toBe(0);
  });

  test('a query-appending literal rule settles after one hop', () => {
    const [rule] = generateProxyRules({
      proxy: [['g.alicdn.com', 'g.alicdn.com?t=2']],
    });
    expect(followRedirects(rule, 'https://g.alicdn.com').hops).toBe(1);
  });

  test('gives up on overlapping literals instead of emitting a looping rule', () => {
    expect(buildGuardedLiteralRedirect('aa', 'aaa')).toBeNull();
    const skipped: any[] = [];
    expect(generateProxyRules({ proxy: [['aa', 'aaa']] }, skipped)).toEqual([]);
    expect(skipped[0]).toMatchObject({ kind: 'proxy', index: 0, pattern: 'aa' });
  });

  test('a self-matching regex rule is skipped with an actionable reason', () => {
    const skipped: any[] = [];
    const rules = generateProxyRules(
      {
        proxy: [
          ['https://a.com/(.*)', 'https://a.com/dev/$1'],
          ['good.com', 'local.com'],
        ],
      },
      skipped
    );
    expect(rules).toHaveLength(1);
    expect(skipped).toEqual([
      {
        kind: 'proxy',
        index: 0,
        pattern: 'https://a.com/(.*)',
        reason: expect.stringContaining('无限重定向'),
      },
    ]);
  });
});

describe('cors patterns', () => {
  test('regex-style entries become a regexFilter, plain domains stay anchored', () => {
    const [regexRule, plainRule] = generateCorsRules({
      cors: ['(.*).b.com', 'a.com'],
    });
    expect(regexRule.condition.regexFilter).toBe('(.*).b.com');
    expect(regexRule.condition.urlFilter).toBeUndefined();
    expect(plainRule.condition.urlFilter).toBe('||a.com');
  });
});

describe('header rules', () => {
  test('sets and removes request and response headers on matching URLs', () => {
    const [rule] = generateHeaderRules({
      headers: [
        {
          match: '127.0.0.1:3000',
          request: { Authorization: 'Bearer abc', 'X-Debug': null },
          response: { 'x-frame-options': null },
        },
      ],
    });
    expect(rule.action.type).toBe('modifyHeaders');
    expect(rule.action.requestHeaders).toEqual([
      { header: 'Authorization', operation: 'set', value: 'Bearer abc' },
      { header: 'X-Debug', operation: 'remove' },
    ]);
    expect(rule.action.responseHeaders).toEqual([
      { header: 'x-frame-options', operation: 'remove' },
    ]);
    expect(rule.condition.regexFilter).toBe('127\\.0\\.0\\.1:3000');
  });

  test('rejects malformed rules with the offending field', () => {
    expect(() => normalizeHeaderRule({ request: { a: 'b' } })).toThrow('headers.match');
    expect(() => normalizeHeaderRule({ match: 'a.com' })).toThrow('至少');
    expect(() =>
      normalizeHeaderRule({ match: 'a.com', request: { 'bad name': 'x' } })
    ).toThrow('头名不合法');
    expect(() =>
      normalizeHeaderRule({ match: 'a.com', request: { a: 1 } })
    ).toThrow('headers.request.a');
  });

  test('invalid rules are skipped and reported', () => {
    const skipped: any[] = [];
    const rules = generateHeaderRules(
      { headers: [{ match: 'a.com' }, { match: 'b.com', request: { a: 'b' } }] },
      skipped
    );
    expect(rules).toHaveLength(1);
    expect(skipped).toEqual([
      { kind: 'headers', index: 0, reason: expect.any(String) },
    ]);
  });
});

describe('resolvePageHosts', () => {
  test('accepts domains, URLs and host:port, and drops invalid entries', () => {
    expect(resolvePageHosts(undefined)).toBeUndefined();
    expect(
      resolvePageHosts([
        'App.Example.com',
        'https://b.example.com:8443/x',
        'localhost:5173',
        'has space',
        42,
      ])
    ).toEqual(['app.example.com', 'b.example.com', 'localhost']);
    expect(resolvePageHosts(['!!'])).toEqual([]);
  });
});

describe('createRequestMatcher', () => {
  test('matches only requests an active rule would touch', () => {
    const matches = createRequestMatcher([
      {
        proxy: [
          ['cdn.example.com/app.js', 'http://127.0.0.1:3000/app.js'],
          ['https://api.example.com/v1/(.*)', 'http://127.0.0.1:4000/$1'],
        ],
        headers: [{ match: '127.0.0.1:4000', request: { a: 'b' } }],
        dev: [{ page: 'https://app.example.com', server: 'http://localhost:5173/' }],
      },
    ]);
    expect(matches('https://cdn.example.com/app.js')).toBe(true);
    expect(matches('https://api.example.com/v1/users')).toBe(true);
    expect(matches('http://127.0.0.1:4000/users')).toBe(true);
    expect(matches('https://app.example.com/dashboard')).toBe(true);
    expect(matches('http://localhost:5173/src/main.ts')).toBe(true);
    expect(matches('https://news.example.org/index.html')).toBe(false);
    expect(createRequestMatcher([])('https://cdn.example.com/app.js')).toBe(false);
  });
});

describe('updateDeclarativeNetRequestRules', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubChrome(unsupported: string[] = []) {
    const updates: any[] = [];
    vi.stubGlobal('chrome', {
      declarativeNetRequest: {
        getDynamicRules: async () => [{ id: 7 }],
        isRegexSupported: async ({ regex }: { regex: string }) => ({
          isSupported: !unsupported.includes(regex),
          reason: 'syntaxError',
        }),
        updateDynamicRules: async (update: any) => {
          updates.push(update);
        },
      },
    });
    return updates;
  }

  test('scopes a group to its pages and keeps ids unique across groups', async () => {
    const updates = stubChrome();
    const result = await updateDeclarativeNetRequestRules(
      [
        { id: '0', proxy: [['a.com/x.js', 'http://127.0.0.1/x.js']], cors: ['127.0.0.1'] },
        {
          id: '9',
          pages: ['app.example.com'],
          proxy: [['b.com/y.js', 'http://127.0.0.1/y.js']],
          cors: ['127.0.0.1'],
          headers: [{ match: '127.0.0.1', request: { Authorization: 'x' } }],
        },
      ],
      false
    );

    expect(result).toEqual({ ok: true, ruleCount: 5, skipped: [] });
    const { removeRuleIds, addRules } = updates[0];
    expect(removeRuleIds).toEqual([7]);
    expect(addRules.map((rule: any) => rule.id)).toEqual([1, 2, 3, 4, 5]);
    expect(addRules.slice(0, 2).every((rule: any) => !rule.condition.initiatorDomains)).toBe(true);
    expect(
      addRules.slice(2).every(
        (rule: any) =>
          JSON.stringify(rule.condition.initiatorDomains) === '["app.example.com"]'
      )
    ).toBe(true);
  });

  test('a group with unusable pages applies nothing rather than everything', async () => {
    const updates = stubChrome();
    const result = await updateDeclarativeNetRequestRules(
      [{ id: '9', pages: ['!!'], proxy: [['b.com/y.js', 'http://127.0.0.1/y.js']] }],
      false
    );
    expect(updates[0].addRules).toEqual([]);
    expect(result.skipped).toEqual([
      { kind: 'pages', group: '9', index: 0, reason: expect.any(String) },
    ]);
  });

  test('drops only the rules whose regex the browser rejects', async () => {
    const updates = stubChrome(['https://a.com/(?!x)(.*)']);
    const result = await updateDeclarativeNetRequestRules(
      [
        {
          id: '3',
          proxy: [
            ['https://a.com/(?!x)(.*)', 'http://127.0.0.1/$1'],
            ['https://b.com/(.*)', 'http://127.0.0.1/$1'],
          ],
        },
      ],
      false
    );
    expect(updates[0].addRules).toHaveLength(1);
    expect(result.ruleCount).toBe(1);
    expect(result.skipped).toEqual([
      {
        kind: 'proxy',
        group: '3',
        index: 0,
        pattern: 'https://a.com/(?!x)(.*)',
        reason: expect.stringContaining('不支持'),
      },
    ]);
  });

  test('disabled removes every rule', async () => {
    const updates = stubChrome();
    const result = await updateDeclarativeNetRequestRules(
      [{ proxy: [['a.com', 'b.com']] }],
      true
    );
    expect(updates[0]).toEqual({ removeRuleIds: [7], addRules: [] });
    expect(result.ruleCount).toBe(0);
  });

  test('reports a whole-batch failure instead of throwing', async () => {
    vi.stubGlobal('chrome', {
      declarativeNetRequest: {
        getDynamicRules: async () => [],
        updateDynamicRules: async () => {
          throw new Error('rule limit exceeded');
        },
      },
    });
    const result = await updateDeclarativeNetRequestRules(
      [{ proxy: [['a.com', 'b.com']] }],
      false
    );
    expect(result).toMatchObject({ ok: false, error: 'rule limit exceeded' });
  });

  test('one rule the browser rejects does not take the others down', async () => {
    const updates: any[] = [];
    vi.stubGlobal('chrome', {
      declarativeNetRequest: {
        getDynamicRules: async () => [{ id: 7 }],
        updateDynamicRules: async (update: any) => {
          const bad = update.addRules.find((rule: any) =>
            /[^\x20-\x7e]/.test(rule.condition.regexFilter)
          );
          if (bad) {
            throw new Error(
              `Rule with id ${bad.id} cannot have non-ascii characters as part of "regexFilter" key.`
            );
          }
          updates.push(update);
        },
      },
    });
    const result = await updateDeclarativeNetRequestRules(
      [
        {
          id: '3',
          proxy: [
            ['a.com/(中文)', 'b.com'],
            ['c.com', 'd.com'],
            ['e.com/文$', 'f.com'],
          ],
        },
      ],
      false
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].removeRuleIds).toEqual([7]);
    expect(updates[0].addRules.map((rule: any) => rule.condition.regexFilter)).toEqual(['c\\.com']);
    expect(result).toMatchObject({ ok: true, ruleCount: 1 });
    expect(result.skipped.map((item) => [item.group, item.index])).toEqual([['3', 0], ['3', 2]]);
    expect(result.skipped[0].reason).toContain('非 ASCII');
  });

  test('a group whose text cannot be parsed is reported', async () => {
    stubChrome();
    const result = await updateDeclarativeNetRequestRules(
      [{ id: '3', invalid: '语法错误' }],
      false
    );
    expect(result.skipped).toEqual([
      { kind: 'config', group: '3', index: 0, reason: '语法错误' },
    ]);
  });
});

describe('rule text edge cases', () => {
  const redirectOf = (rule: any) => [
    rule.condition.regexFilter,
    rule.action.redirect.regexSubstitution,
  ];

  test('capture references that do not exist stay literal', () => {
    const rules = generateProxyRules({
      proxy: [
        ['https://a.com/x.js', 'https://b.com/$1/x.js'],
        ['https://a.com/(.*)', 'https://b.com/$1?p=$2&q=$0'],
      ],
    });
    expect(redirectOf(rules[0])[1]).toBe('https://b.com/$1/x.js');
    expect(redirectOf(rules[1])[1]).toBe('https://b.com/\\1?p=$2&q=$0');
  });

  test('an empty target removes the matched text', () => {
    const [rule] = generateProxyRules({ proxy: [['.min', '']] });
    const [filter, substitution] = redirectOf(rule);
    expect(substitution).toBe('\\1');
    expect('https://a.com/x.min.js'.replace(new RegExp(filter, 'i'), '$1')).toBe(
      'https://a.com/x.js'
    );
  });

  test('a rule written without its own brackets is reported, not applied', () => {
    const skipped: any[] = [];
    const config = { proxy: ['https://a.com', 'https://b.com'] as any };
    expect(generateProxyRules(config, skipped)).toEqual([]);
    expect(skipped).toHaveLength(2);
    expect(createRequestMatcher([config])('https://h.com')).toBe(false);
  });

  test('spaces are ignored in URLs but kept in data: targets', () => {
    const rules = generateProxyRules({
      proxy: [
        [' https://a.com/x.js ', 'https://b.com/ x.js'],
        ['https://a.com/y.js', ' data:text/javascript,var a = 1'],
      ],
    });
    expect(redirectOf(rules[0])).toEqual(['https://a\\.com/x\\.js', 'https://b.com/x.js']);
    expect(redirectOf(rules[1])[1]).toBe('data:text/javascript,var a = 1');
  });

  test('loop detection ignores case, like the browser does', () => {
    expect(isSelfMatchingRule('/App', '/app/v2')).toBe(true);
    expect(isSelfMatchingRule('/App', '/app')).toBe(false);
    const guarded = buildGuardedLiteralRedirect('/App', '/app/v2')!;
    const regex = new RegExp(guarded.regexFilter, 'i');
    const once = 'https://h/App/x'.replace(regex, '/app/v2$1');
    expect(once).toBe('https://h/app/v2/x');
    expect(regex.test(once)).toBe(false);
  });

  test('cors entries with a scheme match as a plain substring', () => {
    const rules = generateCorsRules({
      cors: ['https://a.com/api', '//b.com', 'c.com', '127.0.0.1:3000'],
    });
    expect(rules.map((rule) => rule.condition.urlFilter)).toEqual([
      'https://a.com/api',
      '//b.com',
      '||c.com',
      '||127.0.0.1:3000',
    ]);
  });

  /** 模拟浏览器：只替换匹配到的一段，再按新地址重新匹配 */
  const apply = (rule: any, url: string) =>
    url.replace(
      new RegExp(rule.condition.regexFilter, 'i'),
      rule.action.redirect.regexSubstitution.replace(/\\(\d)/g, '$$$1')
    );

  test('a partial match with a full-address target replaces the whole URL', () => {
    const rules = generateProxyRules({
      proxy: [
        ['/static/app.js', 'http://localhost:3000/app.js'],
        ['/assets/(.*)', 'http://localhost:3000/$1'],
        ['//cdn.com/x.js', 'https://b.com/x.js'],
        ['/api', 'http://127.0.0.1:4000/api'],
      ],
    });
    expect(apply(rules[0], 'https://cdn.com/static/app.js?v=1')).toBe(
      'http://localhost:3000/app.js?v=1'
    );
    expect(apply(rules[1], 'https://cdn.com/assets/a/b.css')).toBe(
      'http://localhost:3000/a/b.css'
    );
    expect(apply(rules[2], 'https://cdn.com/x.js')).toBe('https://b.com/x.js');
    // 目标末尾就是匹配串：再次匹配结果不变，不算循环
    const once = apply(rules[3], 'https://a.com/api/users');
    expect(once).toBe('http://127.0.0.1:4000/api/users');
    expect(apply(rules[3], once)).toBe(once);
  });

  test('rules that already match from the start of the URL are left as they were', () => {
    const rules = generateProxyRules({
      proxy: [
        ['https://a.com/x.js', 'http://localhost/x.js'],
        ['(.*)/path/(.*)', 'http://localhost/$2'],
        ['alinw', 'g'],
      ],
    });
    expect(rules.map((rule) => rule.condition.regexFilter)).toEqual([
      'https://a\\.com/x\\.js',
      '(.*)/path/(.*)',
      'alinw',
    ]);
  });

  test('a full-address target that keeps growing is reported as a loop', () => {
    const skipped: any[] = [];
    expect(
      generateProxyRules({ proxy: [['app.js', 'http://localhost/app.js?debug']] }, skipped)
    ).toEqual([]);
    expect(skipped[0].reason).toContain('无限重定向');
  });

  test('Chinese domains and paths are written the way they appear in URLs', () => {
    const [proxy] = generateProxyRules({ proxy: [['https://中文.com/路径', 'http://localhost/']] });
    expect(proxy.condition.regexFilter).toBe(
      'https://xn--fiq228c\\.com/%E8%B7%AF%E5%BE%84'
    );
    expect(generateCorsRules({ cors: ['中文.com/接口'] })[0].condition.urlFilter).toBe(
      '||xn--fiq228c.com/%E6%8E%A5%E5%8F%A3'
    );
    expect(resolvePageHosts(['中文.com', 'https://例子.cn/a'])).toEqual([
      'xn--fiq228c.com',
      'xn--fsqu00a.cn',
    ]);
    const matches = createRequestMatcher([{ proxy: [['/路径', 'x']] }]);
    expect(matches('https://a.com/%E8%B7%AF%E5%BE%84')).toBe(true);
  });

  test('host:port targets are not mistaken for a scheme', () => {
    const rules = generateProxyRules({
      proxy: [
        ['b.com:8080', 'localhost:3000'],
        ['a.com/hp/', 't.com:8080/hp2/'],
        ['g.alicdn.com', 'g.alicdn.com:8080'],
      ],
    });
    expect(rules).toHaveLength(3);
    expect(apply(rules[0], 'http://b.com:8080/y.js')).toBe('http://localhost:3000/y.js');
    expect(apply(rules[1], 'http://a.com/hp/x.js')).toBe('http://t.com:8080/hp2/x.js');
    expect(apply(rules[2], 'https://g.alicdn.com/x.js')).toBe('https://g.alicdn.com:8080/x.js');
  });

  test('a Chinese domain without a scheme still matches', () => {
    const [rule] = generateProxyRules({ proxy: [['例子.com/文件.js', 'http://localhost/a.js']] });
    const regex = new RegExp(rule.condition.regexFilter!, 'i');
    expect(regex.test('https://xn--fsqu00a.com/%E6%96%87%E4%BB%B6.js')).toBe(true);
    // 开头也可能是文件名
    const [file] = generateProxyRules({ proxy: [['文件.js', 'x.js']] });
    expect(new RegExp(file.condition.regexFilter!, 'i').test('https://a.com/%E6%96%87%E4%BB%B6.js')).toBe(true);
    expect(createRequestMatcher([{ proxy: [['例子.com/a', 'x']] }])('https://xn--fsqu00a.com/a')).toBe(true);
  });

  test('resolves where a request ends up, the same way the browser would', () => {
    const resolve = createRedirectResolver([
      {
        proxy: [
          ['a.com/hit.js', '127.0.0.1:3000/target.js'],
          ['alinw', 'g'],
          ['https://b.com/(.*)', 'http://localhost:4000/$1'],
        ],
        dev: [{ page: 'https://app.com', server: 'http://localhost:5173/' }],
      },
    ]);
    expect(resolve('http://a.com/hit.js')).toEqual(['http://127.0.0.1:3000/target.js']);
    expect(resolve('https://alinw.cdn.com/x.js')).toEqual(['https://g.cdn.com/x.js']);
    expect(resolve('https://b.com/x/y.js?q=$1')).toEqual(['http://localhost:4000/x/y.js?q=$1']);
    expect(resolve('https://app.com/src/main.ts')).toEqual(['http://localhost:5173/src/main.ts']);
    expect(resolve('https://other.com/')).toEqual([]);
  });
});
