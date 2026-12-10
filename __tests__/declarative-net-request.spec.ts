import { afterEach, vi } from 'vitest';
import {
  buildGuardedLiteralRedirect,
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
});
