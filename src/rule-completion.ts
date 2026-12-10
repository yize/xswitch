/**
 * 弹窗规则编辑器的自动补全：rule / dev 代码片段，以及最近请求过的 URL。
 */
import monaco from "./monaco-env";
import {
  DEV,
  DEV_COMPLETION,
  LANGUAGE_JSON,
  RULE,
  RULE_COMPLETION,
} from "./constants";

/** 注册补全，返回值用于在编辑器销毁时注销 */
export function registerRuleCompletion(): monaco.IDisposable {
  return monaco.languages.registerCompletionItemProvider(
    LANGUAGE_JSON,
    {
      provideCompletionItems(
        model: monaco.editor.ITextModel,
        position: monaco.Position
      ) {
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };

        const extraItems: monaco.languages.CompletionItem[] = [
          {
            label: RULE,
            kind: monaco.languages.CompletionItemKind.Method,
            insertText: RULE_COMPLETION,
            insertTextRules:
              monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            range,
          },
          {
            label: DEV,
            kind: monaco.languages.CompletionItemKind.Method,
            detail: "把线上页面映射到本地 dev server",
            insertText: DEV_COMPLETION,
            insertTextRules:
              monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            range,
          },
        ];

        // getUrls 是异步消息，返回 Promise 让补全真正拿到历史 URL
        return new Promise<monaco.languages.CompletionList>((resolve) => {
          try {
            chrome.runtime.sendMessage(
              { action: "getUrls" },
              (response: { urls?: string[] }) => {
                const textArr: monaco.languages.CompletionItem[] = [];
                if (response && response.urls) {
                  response.urls.forEach((item) => {
                    if (item) {
                      textArr.push({
                        label: item,
                        kind: monaco.languages.CompletionItemKind.Text,
                        insertText: item,
                        range,
                      });
                    }
                  });
                }
                resolve({ suggestions: [...textArr, ...extraItems] });
              }
            );
          } catch {
            resolve({ suggestions: extraItems });
          }
        });
      },
    }
  );
}
