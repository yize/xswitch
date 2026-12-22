import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";
import { monacoPatches } from "./monaco-patches.ts";

// 测试单独用 vitest 配置，避免 CRXJS 插件在测试期间运行。
export default defineConfig({
  // 让测试也用上构建时对 monaco 的修补
  plugins: [monacoPatches()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    globals: true,
    environment: "node",
    include: ["__tests__/**/*.spec.ts"],
    // monaco 要经过上面的插件处理，不能直接交给 Node 加载
    server: { deps: { inline: [/monaco-editor/] } },
  },
});
