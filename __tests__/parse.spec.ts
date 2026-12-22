import { JSONC2JSON } from '../src/utils';

const replace = (jsonc: string): unknown => {
  try {
    return JSON.parse(JSONC2JSON(jsonc));
  } catch {
    return 'parsed error';
  }
};

describe('parse', () => {
  test('parse pure JSON', () => {
    const jsonString = `{
  "proxy": [
    [
      "a.com",
      "b.com"
    ]
  ]
}`;

    expect(replace(jsonString)).not.toEqual('parsed error');
  });

  test('parse pure JSON with comma', () => {
    const jsonString = `{
  "proxy": [
    [
      "a.com",
      "b.com",
    ],,,,,
  ],
}`;

    expect(replace(jsonString)).toEqual({ proxy: [['a.com', 'b.com']] });
  });
  test('parse urls with ?? ,', () => {
    const jsonString = `{
  "proxy": [
    [
      "a.com??a.js,b.js",
      "b.com??a.js,b.js",
    ],
  ]
}`;

    expect(replace(jsonString)).toEqual({
      proxy: [['a.com??a.js,b.js', 'b.com??a.js,b.js']]
    });
  });

  test('parse urls with ?? with comments,', () => {
    const jsonString = `{
  "proxy": [
    [
      "a.com??a.js,b.js",
      // 
      "b.com??a.js,b.js",
    ],
  ]
}`;

    expect(replace(jsonString)).toEqual({
      proxy: [['a.com??a.js,b.js', 'b.com??a.js,b.js']]
    });
  });

  test('parse urls with ?? with comments,', () => {
    const jsonString = `{
  "proxy": [
    // jQuery
    [
      // jQuery
      "a.com??a.js,b.js",
      // 
      "b.com??a.js,b.js",
      // jQuery
    ],
    // jQuery
    [
      "jQuery",
      // jQuery
      ,"jQuery.min.js"
      // jQuery
    ]
  ]
}`;

    expect(replace(jsonString)).toEqual({
      proxy: [
        ['a.com??a.js,b.js', 'b.com??a.js,b.js'],
        ['jQuery', 'jQuery.min.js']
      ]
    });
  });

  test('parse reg rules', () => {
    const jsonString = `{
  "proxy": [
    [
      "(.*)a.com??a.js,b.js",
      "$1b.com??a.js,b.js",
    ],
  ]
}`;

    expect(replace(jsonString)).toEqual({
      proxy: [['(.*)a.com??a.js,b.js', '$1b.com??a.js,b.js']]
    });
  });

  test('keeps spaces, commas and comment markers inside strings', () => {
    expect(
      replace(`{
  // 注释
  "headers": [
    { "match": "a.com", "request": { "Authorization": "Bearer xxx" } }, /* 块注释 */
    { "match": "b.com", "response": { "X-A": null } },
  ],
  "proxy": [
    ["https://x/??a.js,/b.js", "data:text/javascript,(function () { var a = [1,]; })() // x"],
  ],
}`)
    ).toEqual({
      headers: [
        { match: 'a.com', request: { Authorization: 'Bearer xxx' } },
        { match: 'b.com', response: { 'X-A': null } },
      ],
      proxy: [
        ['https://x/??a.js,/b.js', 'data:text/javascript,(function () { var a = [1,]; })() // x'],
      ],
    });
  });

  test('handles escaped quotes and trailing backslashes in strings', () => {
    expect(replace(String.raw`{"a": "say \"hi\", // no", "b": "c\\", "d": "e\\\\" } // end`)).toEqual({
      a: 'say "hi", // no',
      b: 'c\\',
      d: 'e\\\\',
    });
  });

  test('broken text is still reported as an error', () => {
    expect(replace('{ "a": "b')).toBe('parsed error');
    expect(replace('{ "a" "b" }')).toBe('parsed error');
    expect(replace('[1 2]')).toBe('parsed error');
  });

  test('an unterminated string full of escapes does not stall the parser', () => {
    const startedAt = performance.now();
    for (const tail of ['', '\\']) {
      expect(replace('{"a": "' + '\\"'.repeat(40_000) + tail)).toBe('parsed error');
    }
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});
