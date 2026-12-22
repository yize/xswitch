<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch, h } from "vue";
import { message, Modal, notification, Button } from "ant-design-vue";
import {
  DeleteOutlined,
  CheckOutlined,
  CloseOutlined,
  QuestionCircleTwoTone,
  CodeTwoTone,
  EditTwoTone,
  BulbTwoTone,
  SnippetsTwoTone,
  HighlightTwoTone,
  WarningTwoTone,
} from "@ant-design/icons-vue";
import monaco from "@/monaco-env";
import { useTheme } from "@/use-theme";
import {
  ANYTHING,
  FORMAT_DOCUMENT_CMD,
  KEY_CODE_S,
  KEY_DOWN,
  PLATFORM_MAC,
  POPUP_HTML_PATH,
  HELP_URL,
  DEFAULT_DUP_DATA,
  JSONC_CONFIG,
} from "@/constants";
import { Enabled, ThemeMode } from "@/enums";
import {
  getConfig,
  setChecked,
  getChecked,
  openLink,
  getEditingConfigKey,
  setEditingConfigKey,
  updateConfigItems,
  getConfigItems,
  removeUnusedItems,
  exportRules,
  importRules,
  isValidRuleExport,
  saveEditorText,
  getConflictDrafts,
  setConflictDraft,
  type ConfigItem,
  type EditorSaveResult,
} from "@/chrome-storage";
import { diffLines, mergeText, splitLines } from "@/text-merge";
import { getEditorConfig } from "@/editor-config";
import { registerRuleCompletion } from "@/rule-completion";
import { describeRuleProblems } from "@/rule-problems";
import type { RuleApplyResult } from "@/rule-status";

const checked = ref(true);
// 正在重命名的分组 id 及输入框内容
const renamingId = ref("");
const renameValue = ref("");
// 后台最近一次应用规则的结果，用于提示哪些规则没有生效
const ruleStatus = ref<RuleApplyResult | null>(null);
const dragoverKey = ref("");
const editKeyForUI = ref("0");
const newItem = ref("");
const items = ref<ConfigItem[]>([]);
// 是否已在独立标签页中打开：popup 弹窗里 getCurrent 返回 undefined，
// 标签页里返回 tab 对象。用于在标签页中隐藏「新标页打开」按钮。
const isInTab = ref(false);

// 主题：自动 / 浅色 / 深色
const { themeMode, isDark, themeConfig, initTheme, setMode } = useTheme();

function onSelectTheme({ key }: { key: ThemeMode }) {
  setMode(key);
}

// Monaco 主题跟随明暗切换
watch(
  isDark,
  (dark) => {
    monaco.editor.setTheme(dark ? "xswitch-dark" : "xswitch-light");
  },
  { immediate: true }
);

const shellRef = ref<HTMLDivElement | null>(null);
const tabsRef = ref<HTMLUListElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
// 选择文件前记录本次导入模式：合并追加 or 覆盖全部
let pendingImportMode: "merge" | "overwrite" = "merge";

let editor: monaco.editor.IStandaloneCodeEditor | null = null;
// 编辑器里当前内容所属的分组；切换分组时等新内容读到之后才变
let editingKey = "0";
let openRequest = 0;
let completionProvider: monaco.IDisposable | null = null;

function preventSave(e: KeyboardEvent) {
  const controlKeyDown = navigator.platform.match(PLATFORM_MAC)
    ? e.metaKey
    : e.ctrlKey;
  if (e.keyCode === KEY_CODE_S && controlKeyDown) {
    e.preventDefault();
  }
}

const ruleProblems = computed<string[]>(() =>
  describeRuleProblems(ruleStatus.value, items.value)
);

let ruleStatusTimer: ReturnType<typeof setTimeout> | undefined;

function refreshRuleStatus() {
  try {
    chrome.runtime.sendMessage(
      { action: "getRuleStatus" },
      (response: { status?: RuleApplyResult | null }) => {
        void chrome.runtime.lastError;
        ruleStatus.value = response?.status ?? null;
      }
    );
  } catch {
    ruleStatus.value = null;
  }
}

// 规则保存后后台会异步重新应用，稍等片刻再取结果
function scheduleRuleStatusRefresh() {
  if (ruleStatusTimer) clearTimeout(ruleStatusTimer);
  ruleStatusTimer = setTimeout(refreshRuleStatus, 400);
}

// 面板开着时，AI（MCP）或另一个标签页也可能改规则。不同步的话，
// 面板会拿自己的旧列表、旧内容写回去，把对方的改动覆盖掉。
// 等存储安静下来再对比，避免把自己正在输入的内容回退。
const SYNC_DELAY = 300;
let syncTimer: ReturnType<typeof setTimeout> | undefined;
let pendingWrites = 0;
let writeCount = 0;
// 编辑器里有没保存成功的内容（如存储空间满了），此时不能拿存储里的旧内容覆盖它
let editorUnsaved = false;
// 正在把外部改动放进编辑器：内容本来就来自存储，不需要再写回去
let applyingExternal = false;

async function trackWrite(write: Promise<unknown>): Promise<boolean> {
  pendingWrites += 1;
  writeCount += 1;
  try {
    await write;
    return true;
  } catch {
    message.error({ content: "保存失败，改动没有写入", key: "save-failed" });
    return false;
  } finally {
    pendingWrites -= 1;
  }
}

/**
 * 修改分组列表：先在界面上生效，再基于存储里的最新列表按 id 修改并写回。
 * 不能把界面上的列表整体写回去，它可能还没包含 AI 刚建的分组。
 */
function changeItems(update: (list: ConfigItem[]) => ConfigItem[]) {
  items.value = update(items.value);
  const write = updateConfigItems(update);
  void trackWrite(write);
  write
    .then((list) => {
      items.value = Array.from(list);
    })
    .catch(() => undefined);
}

/**
 * 把内容放进编辑器：只改有差别的行，光标、滚动位置和撤销记录都保留。
 * 内容来自存储，不需要再写回去。
 */
function applyEditorText(text: string) {
  const model = editor?.getModel();
  if (!editor || !model) return;
  const hunks = diffLines(splitLines(model.getValue()), splitLines(text));
  applyingExternal = true;
  try {
    if (!hunks) {
      const view = editor.saveViewState();
      editor.setValue(text);
      editor.restoreViewState(view);
      return;
    }
    if (hunks.length === 0) return;
    const lineCount = model.getLineCount();
    const lineEnd = (line: number) => model.getLineMaxColumn(line);
    const edits = hunks.map(({ start, end, lines }) => {
      // 行号从 1 开始；替换的行一直到末尾时，连同前面的换行一起换掉
      if (end < lineCount) {
        return {
          range: new monaco.Range(start + 1, 1, end + 1, 1),
          text: lines.map((line) => `${line}\n`).join(""),
        };
      }
      if (start === 0) {
        return { range: model.getFullModelRange(), text: lines.join("\n") };
      }
      return {
        range: new monaco.Range(start, lineEnd(start), lineCount, lineEnd(lineCount)),
        text: lines.map((line) => `\n${line}`).join(""),
      };
    });
    editor.pushUndoStop();
    editor.executeEdits("xswitch-sync", edits);
    editor.pushUndoStop();
  } finally {
    applyingExternal = false;
  }
}

// 编辑器内容所依据的存储内容。保存时拿它和存储里的现状比，
// 不一致说明 AI 或别的标签页改过，要合并而不是直接覆盖。
let editorBase: string | undefined;
// 编辑器每换一次分组加一，旧分组的保存结果回来时据此丢弃
let editorGeneration = 0;
let saving = false;
let saveAgain = false;
let saveLoop: Promise<void> = Promise.resolve();
// 当前分组和别处改了同一处、等用户选择：期间暂停保存，用户的内容存成草稿。
// theirs 是发现冲突时存储里的内容，「保留我的」以它为依据合并
let conflict: { key: string; theirs: string | undefined } | null = null;
let conflictNoticeOpen = false;
let resolvingConflict = false;
let resolveTask: Promise<void> = Promise.resolve();

const CONFLICT_KEY = "editor-conflict";

/** 根据一次保存的结果更新编辑器；mine 是这次保存的内容 */
function applySaveResult(result: EditorSaveResult, mine: string) {
  if (!editor) return;
  if (result.status === "conflict") {
    conflict = { key: editingKey, theirs: result.theirs };
    editorUnsaved = true;
    saveDraft();
    showConflictNotice();
    return;
  }
  editorUnsaved = false;
  if (result.status === "saved") {
    editorBase = result.text;
    return;
  }
  // 合并成功：把对方的改动放进编辑器。等待期间用户可能又输入了，再合一次
  const now = editor.getValue();
  const local = now === mine ? result.text : mergeText(mine, now, result.text);
  if (local === null) {
    // 合不上就仍以 mine 为依据，下次保存会发现冲突并请用户选择
    editorBase = mine;
    return;
  }
  editorBase = result.text;
  applyEditorText(local);
}

async function saveEditorOnce() {
  if (!editor) return;
  const key = editingKey;
  const generation = editorGeneration;
  const mine = editor.getValue();
  let result: EditorSaveResult | undefined;
  const ok = await trackWrite(
    saveEditorText(mine, key, editorBase).then((value) => {
      result = value;
    })
  );
  if (!editor || generation !== editorGeneration) return;
  if (!ok || !result) {
    editorUnsaved = true;
    return;
  }
  applySaveResult(result, mine);
}

function persistEditor() {
  if (!editor || applyingExternal) return;
  if (conflict) {
    // 正在处理用户的选择时不动草稿，处理完会按正常流程补存
    if (resolvingConflict) return;
    saveDraft();
    if (!conflictNoticeOpen) showConflictNotice();
    return;
  }
  if (saving) {
    saveAgain = true;
    return;
  }
  // 同一时间只保存一次，保证每次保存依据的都是上一次写进去的内容
  saving = true;
  saveLoop = (async () => {
    try {
      do {
        saveAgain = false;
        await saveEditorOnce();
      } while (saveAgain && !conflict);
    } finally {
      saving = false;
    }
  })();
}

/** 把冲突期间编辑器里的内容存成草稿 */
function saveDraft() {
  if (!editor || !conflict) return;
  setConflictDraft(conflict.key, {
    text: editor.getValue(),
    theirs: conflict.theirs,
  }).catch(() => {
    message.error({ content: "草稿保存失败，请尽快选择保留哪一份", key: "draft-failed" });
  });
}

function finishConflict(key: string) {
  conflict = null;
  void setConflictDraft(key, null).catch(() => undefined);
}

/**
 * 双方改了同一处：用不抢焦点的提示请用户选择，选之前可以继续输入，暂不保存。
 * 关掉提示等于先不决定，再输入时会再问；换分组或关掉面板后，回到这个分组时也会再问。
 */
function showConflictNotice() {
  if (!conflict) return;
  conflictNoticeOpen = true;
  notification.warning({
    key: CONFLICT_KEY,
    message: "这个分组刚被别处改过",
    description:
      "AI 或另一个标签页刚改了这个分组，和你正在改的是同一处，没法自动合并。你的改动暂未保存，请选择保留哪一份。",
    duration: 0,
    btn: () =>
      h("span", { style: "display:flex;gap:8px" }, [
        h(Button, { size: "small", onClick: () => resolveConflict("theirs") }, () => "用对方的"),
        h(
          Button,
          { type: "primary", size: "small", onClick: () => resolveConflict("mine") },
          () => "保留我的"
        ),
      ]),
    onClose: () => {
      conflictNoticeOpen = false;
    },
  });
}

function resolveConflict(choice: "mine" | "theirs") {
  const current = conflict;
  if (!editor || !current || resolvingConflict || current.key !== editingKey) return;
  resolvingConflict = true;
  notification.close(CONFLICT_KEY);
  const generation = editorGeneration;
  const stillHere = () =>
    !!editor && generation === editorGeneration && conflict === current;
  resolveTask = (async () => {
    try {
      if (choice === "theirs") {
        const theirs = (await getConfig(current.key))[JSONC_CONFIG];
        if (!stillHere()) return;
        finishConflict(current.key);
        editorUnsaved = false;
        editorBase = theirs;
        applyEditorText(theirs ?? DEFAULT_DUP_DATA);
        return;
      }
      // 以发现冲突时对方的内容为依据：冲突那一处用自己的，之后对方在别处的改动保留
      const mine = editor!.getValue();
      let result: EditorSaveResult | undefined;
      const ok = await trackWrite(
        saveEditorText(mine, current.key, current.theirs).then((value) => {
          result = value;
        })
      );
      if (!stillHere()) return;
      if (!ok || !result) {
        showConflictNotice();
        return;
      }
      if (result.status === "conflict") {
        // 提示出现之后对方又改了同一处，以最新的内容再问一次
        conflict = { key: current.key, theirs: result.theirs };
        saveDraft();
        showConflictNotice();
        return;
      }
      finishConflict(current.key);
      applySaveResult(result, mine);
    } finally {
      resolvingConflict = false;
    }
    // 选择期间又输入的内容按正常流程补存；存储里还没有内容时把默认内容存进去
    persistEditor();
  })();
}

/** 编辑器会统一换行符，比较内容时忽略这个差别 */
function isSameText(a: string, b: string): boolean {
  return a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
}

function scheduleSync() {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => void syncFromStorage(), SYNC_DELAY);
}

async function syncFromStorage() {
  const key = editingKey;
  const writesBefore = writeCount;
  const [list, config, enabled] = await Promise.all([
    getConfigItems(),
    getConfig(key),
    getChecked(),
  ]);
  // 读取期间本地又有改动，读到的内容可能已过期，稍后重来
  if (pendingWrites > 0 || writesBefore !== writeCount || key !== editingKey) {
    scheduleSync();
    return;
  }
  checked.value = enabled !== Enabled.NO;
  if (JSON.stringify(list) !== JSON.stringify(items.value)) {
    items.value = Array.from(list);
  }
  if (!list.some((item) => item.id === key)) {
    // 正在编辑的分组被删了：换到默认分组，否则后续输入会写进不存在的分组
    await openGroup("0");
    return;
  }
  const text = config[JSONC_CONFIG];
  if (saving) {
    scheduleSync();
    return;
  }
  if (editor && !editorUnsaved && !conflict && text !== undefined) {
    editorBase = text;
    if (!isSameText(text, editor.getValue())) applyEditorText(text);
  }
}

function handleStorageChanged() {
  scheduleRuleStatusRefresh();
  scheduleSync();
}

function handleFormat() {
  editor?.getAction(FORMAT_DOCUMENT_CMD)?.run();
}

function startRename(item: ConfigItem) {
  renamingId.value = item.id;
  renameValue.value = item.name;
}

function cancelRename() {
  renamingId.value = "";
}

function commitRename() {
  const id = renamingId.value;
  if (!id) return;
  renamingId.value = "";
  const name = renameValue.value.trim();
  const current = items.value.find((item) => item.id === id);
  if (!name || !current || current.name === name) return;
  changeItems((list) =>
    list.map((item) => (item.id === id ? { ...item, name } : item))
  );
}

/**
 * 在编辑器里打开一个分组。读到内容之后才切换 editingKey：
 * 编辑器每次变化都会按 editingKey 保存，提前切换会把旧内容写进新分组。
 */
async function openGroup(id: string) {
  const request = ++openRequest;
  editKeyForUI.value = id;
  let config: Awaited<ReturnType<typeof getConfig>>;
  let drafts: Awaited<ReturnType<typeof getConflictDrafts>>;
  for (;;) {
    // 先等手头的保存写完，否则最后几次输入会跟着编辑器内容一起被换掉
    while (saving || resolvingConflict) await Promise.all([saveLoop, resolveTask]);
    if (request !== openRequest) return;
    [config, drafts] = await Promise.all([getConfig(id), getConflictDrafts()]);
    // 等待期间又点了别的分组，以最后一次为准
    if (request !== openRequest) return;
    if (!saving && !resolvingConflict) break;
  }
  // 离开的分组还在等用户选择：内容留作草稿，回到这个分组时再问
  if (conflict) {
    if (items.value.some((item) => item.id === conflict!.key)) saveDraft();
    else finishConflict(conflict.key);
    conflict = null;
    notification.close(CONFLICT_KEY);
  }
  editingKey = id;
  editorGeneration += 1;
  const draft = drafts[id];
  if (draft) {
    // 上次没选完的冲突：恢复用户的内容，再问一次
    conflict = { key: id, theirs: draft.theirs };
    editorBase = draft.theirs;
    editorUnsaved = true;
    editor?.setValue(draft.text);
    showConflictNotice();
  } else {
    editorBase = config[JSONC_CONFIG];
    editorUnsaved = false;
    editor?.setValue(config[JSONC_CONFIG] || DEFAULT_DUP_DATA);
  }
  setEditingConfigKey(id);
}

function handleSetEditingKey(id: string) {
  if (id === editingKey) {
    // 已经打开着，只需取消还没完成的切换；重新读取可能拿到保存前的旧内容
    openRequest += 1;
    editKeyForUI.value = id;
    return;
  }
  void openGroup(id);
}

function handleToggle(value: boolean) {
  checked.value = value;
  setChecked(value);
}

function handleOpenNewTab() {
  openLink(POPUP_HTML_PATH, true);
}

function handleOpenReadme() {
  openLink(HELP_URL);
}

// 触发浏览器下载一个文本文件
function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // 释放对象 URL，避免内存泄漏
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function handleExportRules() {
  try {
    const payload = await exportRules();
    const date = new Date().toISOString().slice(0, 10);
    downloadTextFile(
      `xswitch-rules-${date}.json`,
      JSON.stringify(payload, null, 2)
    );
    message.success("规则已导出");
  } catch {
    message.error("导出失败");
  }
}

// 重新从存储加载分组列表与编辑器内容（导入后刷新 UI）
async function reloadFromStorage(preferKey?: string) {
  items.value = Array.from(await getConfigItems());
  const key =
    preferKey && items.value.some((it) => it.id === preferKey)
      ? preferKey
      : items.value[0]?.id || "0";
  await openGroup(key);
}

// 点击「导入」菜单：记录模式，覆盖模式先二次确认再打开文件选择框
function handleImportMenuClick({ key }: { key: string }) {
  if (key === "export") {
    handleExportRules();
    return;
  }
  const mode = key === "import-overwrite" ? "overwrite" : "merge";
  const openPicker = () => {
    pendingImportMode = mode;
    fileInputRef.value?.click();
  };
  if (mode === "overwrite") {
    Modal.confirm({
      title: "覆盖导入",
      content: () =>
        h("span", [
          "将用导入文件中的规则",
          h(
            "span",
            { style: "color:#ff4d4f;font-weight:600" },
            "替换当前全部规则"
          ),
          "，确定继续？",
        ]),
      okText: "覆盖",
      okType: "danger",
      cancelText: "取消",
      onOk: openPicker,
    });
  } else {
    openPicker();
  }
}

async function onImportFileChange(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files && input.files[0];
  // 允许再次选择同一文件：清空 value
  input.value = "";
  if (!file) {
    return;
  }
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!isValidRuleExport(data)) {
      message.error("文件格式不正确，不是有效的 XSwitch 规则文件");
      return;
    }

    if (pendingImportMode === "overwrite") {
      // 逃生通道：覆盖前先快照当前全部规则，覆盖后提供「撤销」一键恢复
      const backup = await exportRules();
      await importRules(data, "overwrite");
      await reloadFromStorage("0");
      const undoKey = "import-overwrite-undo";
      notification.open({
        key: undoKey,
        message: "已覆盖导入规则",
        description: "原有规则已被替换。如误操作，可在关闭前点击「撤销」恢复。",
        duration: 10,
        btn: () =>
          h(
            Button,
            {
              type: "primary",
              size: "small",
              onClick: async () => {
                await importRules(backup, "overwrite");
                await reloadFromStorage("0");
                notification.close(undoKey);
                message.success("已恢复到覆盖前的规则");
              },
            },
            () => "撤销"
          ),
      });
    } else {
      await importRules(data, "merge");
      await reloadFromStorage(editingKey);
      message.success(`已合并导入 ${data.items.length} 个分组`);
    }
  } catch {
    message.error("导入失败：无法解析文件");
  }
}

function handleDragStart(ev: DragEvent, id: string) {
  ev.dataTransfer?.setData("application/my-app", id);
  if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
}

function handleDragOver(ev: DragEvent, id: string) {
  ev.preventDefault();
  dragoverKey.value = id;
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
}

function handleDrop(ev: DragEvent, id: string) {
  ev.preventDefault();
  const srcId = ev.dataTransfer?.getData("application/my-app") || "";
  dragoverKey.value = "";
  swapItem(srcId, id);
}

function swapItem(srcItemId: string, destItemId: string) {
  if (!srcItemId || srcItemId === destItemId) return;
  changeItems((list) => {
    const srcIdx = list.findIndex((item) => item.id === srcItemId);
    const destIdx = list.findIndex((item) => item.id === destItemId);
    if (srcIdx < 0 || destIdx < 0) return list;
    const next = [...list];
    [next[srcIdx], next[destIdx]] = [next[destIdx], next[srcIdx]];
    return next;
  });
}

function handleSetActive(id: string, active: boolean) {
  changeItems((list) =>
    list.map((item) => (item.id === id ? { ...item, active } : item))
  );
}

async function handleAdd() {
  const name = newItem.value.trim();
  if (name === "") {
    message.error("分组名称不能为空");
    return;
  }
  let id = Date.now();
  while (items.value.some((item) => item.id === String(id))) id += 1;
  const group = { id: String(id), name, active: true };
  changeItems((list) =>
    list.some((item) => item.id === group.id) ? list : [...list, group]
  );
  await openGroup(group.id);
  setTimeout(() => {
    if (tabsRef.value) {
      tabsRef.value.scrollTop = tabsRef.value.scrollHeight;
    }
  }, 0);
  newItem.value = "";
}

async function handleRemove(id: string) {
  const idx = items.value.findIndex((item) => item.id === id);
  if (idx < 0) return;
  const newItems = items.value.filter((item) => item.id !== id);
  changeItems((list) => list.filter((item) => item.id !== id));
  // 删的是正在编辑的分组才需要换一个打开；拖动排序后它可能排在第一位
  if (id === editingKey || id === editKeyForUI.value) {
    await openGroup(newItems[Math.max(idx - 1, 0)]?.id || "0");
  }
}

onMounted(async () => {
  checked.value = (await getChecked()) !== Enabled.NO;

  // 加载主题设置（自动/浅色/深色）
  await initTheme();

  // 判断当前是否已在独立标签页中打开
  try {
    chrome.tabs.getCurrent((tab) => {
      isInTab.value = !!tab;
    });
  } catch {
    isInTab.value = false;
  }

  items.value = Array.from(await getConfigItems());
  // 上次编辑的分组可能已被 AI 或另一个标签页删掉，此时回到默认分组
  const lastKey = await getEditingConfigKey();
  editingKey = items.value.some((item) => item.id === lastKey) ? lastKey : "0";
  editKeyForUI.value = editingKey;
  const config = await getConfig(editingKey);
  const drafts = await getConflictDrafts();
  // 分组已经不在的草稿没用了
  Object.keys(drafts)
    .filter((key) => !items.value.some((item) => item.id === key))
    .forEach((key) => void setConflictDraft(key, null).catch(() => undefined));
  const draft = drafts[editingKey];
  editorBase = draft ? draft.theirs : config[JSONC_CONFIG];
  await removeUnusedItems();

  let monacoReady = true;
  if (shellRef.value) {
    editor = monaco.editor.create(shellRef.value, {
      ...getEditorConfig(draft ? draft.text : config[JSONC_CONFIG]),
      theme: isDark.value ? "xswitch-dark" : "xswitch-light",
    });
    if (draft) {
      // 上次关掉面板时还没选完的冲突：恢复用户的内容，再问一次
      conflict = { key: editingKey, theirs: draft.theirs };
      editorUnsaved = true;
      showConflictNotice();
    }
    persistEditor();

    completionProvider = registerRuleCompletion();

    editor.onDidChangeModelContent(() => persistEditor());

    editor.onDidScrollChange(() => {
      if (monacoReady && editor) {
        editor.trigger(ANYTHING, FORMAT_DOCUMENT_CMD, null);
        monacoReady = false;
      }
    });
  }

  document.addEventListener(KEY_DOWN, preventSave, false);
  chrome.storage.onChanged.addListener(handleStorageChanged);
  refreshRuleStatus();
});

onBeforeUnmount(() => {
  document.removeEventListener(KEY_DOWN, preventSave, false);
  chrome.storage.onChanged.removeListener(handleStorageChanged);
  if (ruleStatusTimer) clearTimeout(ruleStatusTimer);
  if (syncTimer) clearTimeout(syncTimer);
  completionProvider?.dispose();
  editor?.dispose();
});
</script>

<template>
  <a-config-provider :theme="themeConfig">
    <div
      class="flex overflow-hidden"
      :class="isInTab ? 'w-screen max-w-[100vw]' : 'w-[800px]'"
    >
      <div
        class="flex flex-col items-baseline flex-none min-h-[600px] h-screen border-r border-black/[0.06] dark:border-white/10"
      >
        <ul
          ref="tabsRef"
          class="p-0 w-[220px] whitespace-nowrap overflow-auto z-[2] mb-0 pt-1 pb-[44px] flex-1"
        >
          <li
            v-for="item in items"
            :id="item.id"
            :key="item.id"
            :draggable="item.id !== renamingId"
            class="group flex items-center gap-[6px] mx-2 my-0.5 px-3 leading-[40px] rounded-lg cursor-pointer transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            :class="[
              item.id === editKeyForUI
                ? 'bg-[#e6f4ff]! text-[#1677ff]! font-medium dark:bg-[#1677ff]/[0.16]! dark:text-[#69b1ff]!'
                : '',
              item.id === dragoverKey
                ? 'bg-[#1677ff]/[0.08]! ring-1 ring-inset ring-[#1677ff]/40'
                : '',
            ]"
            @click="handleSetEditingKey(item.id)"
            @dragstart="(e) => handleDragStart(e, item.id)"
            @dragover="(e) => handleDragOver(e, item.id)"
            @drop="(e) => handleDrop(e, item.id)"
            @dragend="dragoverKey = ''"
          >
            <a-checkbox
              :checked="item.active"
              :disabled="item.id === '0'"
              @change="handleSetActive(item.id, !item.active)"
              @click.stop
            />
            <a-input
              v-if="item.id === renamingId"
              :ref="(el: any) => el?.focus?.()"
              v-model:value="renameValue"
              size="small"
              class="flex-1"
              @click.stop
              @press-enter="commitRename"
              @blur="commitRename"
              @keydown.esc.stop="cancelRename"
            />
            <span
              v-else
              class="flex-1 overflow-hidden"
              title="双击重命名"
              @dblclick.stop="startRename(item)"
            >{{ item.name }}</span>
            <a-popconfirm
              v-if="item.id !== '0'"
              title="确定删除这个分组？"
              @confirm="handleRemove(item.id)"
            >
              <delete-outlined
                class="hidden opacity-0 cursor-pointer group-hover:inline-block group-hover:opacity-50 hover:opacity-100!"
                @click.stop
              />
            </a-popconfirm>
          </li>
        </ul>
        <div
          class="w-full p-[10px] z-[3] bg-white dark:bg-[#141414] border-t border-black/[0.06] dark:border-white/10"
        >
          <a-input
            v-model:value="newItem"
            class="mt-2"
            placeholder="新建规则名称"
            @press-enter="handleAdd"
          >
            <template #suffix>
              <edit-two-tone
                class="text-[18px] cursor-pointer"
                @click="handleAdd"
              />
            </template>
          </a-input>
        </div>
      </div>
      <div
        ref="shellRef"
        class="flex-1 min-w-0 min-h-[600px] h-screen"
      />
    </div>

    <div
      class="fixed right-[20px] top-[13px] z-[1] cursor-pointer flex flex-row items-center gap-[14px]"
    >
      <a-switch
        :checked="checked"
        @change="handleToggle"
      >
        <template #checkedChildren>
          <check-outlined />
        </template>
        <template #unCheckedChildren>
          <close-outlined />
        </template>
      </a-switch>

      <a-popover
        v-if="ruleProblems.length > 0"
        placement="bottomRight"
        title="以下规则没有生效"
      >
        <template #content>
          <ul class="m-0 pl-4 max-w-[420px] list-disc">
            <li
              v-for="(problem, idx) in ruleProblems"
              :key="idx"
              class="break-all"
            >
              {{ problem }}
            </li>
          </ul>
        </template>
        <warning-two-tone
          two-tone-color="#faad14"
          class="flex items-center justify-center h-[22px] text-[18px] leading-none align-middle"
        />
      </a-popover>

      <highlight-two-tone
        title="格式化"
        class="flex items-center justify-center h-[22px] text-[18px] leading-none align-middle"
        @click="handleFormat"
      />

      <a-dropdown :trigger="['click']">
        <bulb-two-tone class="flex items-center justify-center h-[22px] text-[18px] leading-none align-middle" />
        <template #overlay>
          <a-menu
            :selected-keys="[themeMode]"
            @click="onSelectTheme"
          >
            <a-menu-item :key="ThemeMode.AUTO">
              跟随系统
            </a-menu-item>
            <a-menu-item :key="ThemeMode.LIGHT">
              浅色
            </a-menu-item>
            <a-menu-item :key="ThemeMode.DARK">
              深色
            </a-menu-item>
          </a-menu>
        </template>
      </a-dropdown>

      <a-dropdown :trigger="['click']">
        <snippets-two-tone class="flex items-center justify-center h-[22px] text-[18px] leading-none align-middle" />
        <template #overlay>
          <a-menu @click="handleImportMenuClick">
            <a-menu-item key="export">
              导出规则
            </a-menu-item>
            <a-menu-item key="import-merge">
              导入并合并
            </a-menu-item>
            <a-menu-item
              key="import-overwrite"
              danger
            >
              导入并覆盖
            </a-menu-item>
          </a-menu>
        </template>
      </a-dropdown>

      <question-circle-two-tone
        class="flex items-center justify-center h-[22px] text-[18px] leading-none align-middle"
        @click="handleOpenReadme"
      />

      <code-two-tone
        v-if="!isInTab"
        class="flex items-center justify-center h-[22px] text-[18px] leading-none align-middle"
        @click="handleOpenNewTab"
      />
    </div>

    <input
      ref="fileInputRef"
      type="file"
      accept="application/json,.json"
      class="hidden"
      @change="onImportFileChange"
    >
  </a-config-provider>
</template>
