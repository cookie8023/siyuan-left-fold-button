import {
  Plugin,
  Setting,
  getAllEditor,
  showMessage,
} from "siyuan";
import type { IOperation, IProtyle, Protyle } from "siyuan";
import "./style.css";

/** 插件配置在思源存储中的名称 */
const STORAGE_NAME = "left-fold-button-config";

/**
 * 折叠按钮几何与思源原生 gutter 折叠按钮保持一致：
 * 按钮 16×34，悬停底色 20×20；位于原生父级块标左侧，两个 20×20 悬停底色之间保留原生按钮同款的 2px 间距。
 */
const BUTTON_WIDTH = 16;
const BUTTON_HEIGHT = 34;
const NATIVE_HOVER_SIZE = 20;
const NATIVE_HOVER_GAP = 2;

/** 需要插件补折叠按钮的块类型：标题、列表项等原生已有折叠入口的块不再添加 */
type FoldableType = "NodeBlockquote" | "NodeCallout" | "NodeSuperBlock";

const FOLDABLE_SELECTOR = [
  '[data-node-id][data-type="NodeBlockquote"]',
  '[data-node-id][data-type="NodeCallout"]',
  '[data-node-id][data-type="NodeSuperBlock"]',
].join(",");

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

interface SavedConfig {
  enabled?: boolean;
}

interface ButtonRecord {
  button: HTMLButtonElement;
  el: HTMLElement;
  type: FoldableType;
  id: string;
}

interface PendingFold {
  folded: boolean;
  until: number;
}

interface EditorState {
  protyle: IProtyle;
  editor: Protyle;
  wysiwyg: HTMLElement;
  content: HTMLElement;
  layer: HTMLElement;
  observer: MutationObserver;
  gutterObserver: MutationObserver;
  gutterEl: HTMLElement | null;
  resizeObserver?: ResizeObserver;
  buttons: Map<string, ButtonRecord>;
  /** 点击按钮后的短暂乐观状态，等待 DOM/事务落盘期间避免箭头状态回跳 */
  pendingFold: Map<string, PendingFold>;
  /** 仅在鼠标停在插件箭头上时锁定当前块，避免箭头从鼠标下方消失 */
  arrowHoverId: string | null;
  /** 当前显示的插件箭头块 id */
  activeId: string | null;
  /** 上一次已知的滚动位置，用于区分真实滚动与折叠高度变化触发的同位置 scroll 事件 */
  lastScrollTop: number;
  refreshRaf: number;
  mirrorRaf: number;
  destroyed: boolean;
  disposers: Array<() => void>;
}

export default class LeftFoldButtonPlugin extends Plugin {
  private enabled = true;
  private unloaded = false;
  private readonly states = new Map<IProtyle, EditorState>();
  /** 当前版本下由插件负责补按钮的块类型 */
  private customTypes = new Set<FoldableType>([
    "NodeBlockquote",
    "NodeCallout",
    "NodeSuperBlock",
  ]);

  async onload(): Promise<void> {
    if (this.compareKernelVersion("3.9.1") >= 0) {
      // 思源 3.9.1 起原生 gutter 已为提示块提供折叠按钮，不再重复添加
      this.customTypes.delete("NodeCallout");
    }
    this.setupSetting();
    this.bindEditorEvents();

    let saved: SavedConfig | null = null;
    try {
      saved = (await this.loadData(STORAGE_NAME)) as SavedConfig | null;
    } catch (error) {
      console.warn("[left-fold-button] 读取设置失败，使用默认值：", error);
    }

    this.enabled = saved?.enabled !== false;
    if (this.enabled) {
      this.attachAllEditors();
    } else {
      this.detachAllEditors();
    }
  }

  onLayoutReady(): void {
    if (this.enabled) {
      this.attachAllEditors();
    }
  }

  onunload(): void {
    this.unloaded = true;
    this.eventBus.off("loaded-protyle-static", this.handleProtyleLoaded);
    this.eventBus.off("loaded-protyle-dynamic", this.handleProtyleLoaded);
    this.eventBus.off("switch-protyle", this.handleProtyleLoaded);
    this.eventBus.off("destroy-protyle", this.handleProtyleDestroyed);
    this.detachAllEditors();
  }

  // ---------------------------------------------------------------------------
  // 版本适配：标题、列表项始终使用原生折叠；提示块在 3.9.1+ 已有原生折叠箭头
  // ---------------------------------------------------------------------------

  private compareKernelVersion(target: string): number {
    const raw = String(
      (window as unknown as { siyuan?: { config?: { system?: { kernelVersion?: string } } } })
        .siyuan?.config?.system?.kernelVersion ?? "",
    );
    const parse = (value: string): number[] =>
      value
        .split(/[^\d]+/)
        .filter(Boolean)
        .slice(0, 3)
        .map((part) => Number.parseInt(part, 10) || 0);
    const current = parse(raw);
    const expected = parse(target);
    for (let index = 0; index < 3; index += 1) {
      const diff = (current[index] ?? 0) - (expected[index] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  // ---------------------------------------------------------------------------
  // 设置
  // ---------------------------------------------------------------------------

  private setupSetting(): void {
    this.setting = new Setting({
      confirmCallback: () => {
        void this.persistConfig();
      },
    });

    this.setting.addItem({
      title: this.t("enableLeftFold", "启用左侧折叠按钮"),
      description: this.t(
        "enableLeftFoldDesc",
        "为原生未提供折叠箭头的块（引述块、超级块，以及旧版中的提示块）启用左侧折叠按钮：按钮与原生块标同步显示或隐藏，仅在块首行出现原生块标时显示；标题、列表项继续使用思源原生折叠。",
      ),
      direction: "row",
      createActionElement: () => {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.className = "b3-switch";
        input.checked = this.enabled;
        input.setAttribute("aria-label", this.t("enableLeftFold", "启用左侧折叠按钮"));
        input.addEventListener("change", () => {
          void this.setEnabled(input.checked);
        });
        return input;
      },
    });
  }

  private async setEnabled(enabled: boolean): Promise<void> {
    const changed = this.enabled !== enabled;
    this.enabled = enabled;

    // 开关一旦变化就立即持久化，无需等待设置对话框的“确定”按钮
    await this.persistConfig();

    if (enabled) {
      this.attachAllEditors();
    } else if (changed) {
      this.detachAllEditors();
    }
  }

  private async persistConfig(): Promise<void> {
    try {
      await this.saveData(STORAGE_NAME, { enabled: this.enabled } satisfies SavedConfig);
    } catch (error) {
      console.error("[left-fold-button] 保存设置失败：", error);
      showMessage(this.t("saveFailed", "保存左侧折叠按钮设置失败"));
    }
  }

  private t(key: string, fallback: string): string {
    const value = this.i18n?.[key];
    return typeof value === "string" && value ? value : fallback;
  }

  // ---------------------------------------------------------------------------
  // 编辑器生命周期与事件监听（全部使用官方 EventBus）
  // ---------------------------------------------------------------------------

  private handleProtyleLoaded = (event: CustomEvent<{ protyle: IProtyle }>): void => {
    if (!this.enabled || this.unloaded) return;
    const protyle = event.detail?.protyle;
    if (!protyle) return;

    const existing = this.states.get(protyle);
    if (existing) {
      // 某些页面刷新场景会替换 Wysiwyg DOM，旧观察器已失效，需要重新挂载
      if (existing.wysiwyg !== protyle.wysiwyg?.element || !existing.wysiwyg.isConnected) {
        this.detachEditor(protyle);
        this.attachEditor(protyle);
      } else {
        this.scheduleRefresh(existing);
      }
      return;
    }
    this.attachEditor(protyle);
  };

  private handleProtyleDestroyed = (event: CustomEvent<{ protyle: IProtyle }>): void => {
    const protyle = event.detail?.protyle;
    if (protyle) {
      this.detachEditor(protyle);
    }
  };

  private bindEditorEvents(): void {
    this.eventBus.on("loaded-protyle-static", this.handleProtyleLoaded);
    this.eventBus.on("loaded-protyle-dynamic", this.handleProtyleLoaded);
    this.eventBus.on("switch-protyle", this.handleProtyleLoaded);
    this.eventBus.on("destroy-protyle", this.handleProtyleDestroyed);
  }

  private attachAllEditors(): void {
    if (!this.enabled || this.unloaded) return;
    let editors: Protyle[] = [];
    try {
      editors = getAllEditor() ?? [];
    } catch (error) {
      console.warn("[left-fold-button] 获取编辑器列表失败：", error);
      return;
    }
    for (const editor of editors) {
      if (editor?.protyle) {
        this.attachEditor(editor.protyle);
      }
    }
  }

  private detachAllEditors(): void {
    for (const protyle of Array.from(this.states.keys())) {
      this.detachEditor(protyle);
    }
  }

  // ---------------------------------------------------------------------------
  // 为单个编辑器挂载左侧按钮层与 DOM 观察器
  // ---------------------------------------------------------------------------

  private attachEditor(protyle: IProtyle): void {
    if (!this.enabled || this.unloaded || !protyle) return;
    if (this.states.has(protyle)) {
      this.scheduleRefresh(this.states.get(protyle)!);
      return;
    }
    if (protyle.lite) return;

    const protyleElement = protyle.element;
    const wysiwyg = protyle.wysiwyg?.element;
    if (!protyleElement || !wysiwyg || !wysiwyg.isConnected) return;
    if (protyleElement.classList.contains("protyle-lite-fragment")) return;

    const content =
      protyle.contentElement ??
      wysiwyg.closest<HTMLElement>(".protyle-content") ??
      protyleElement;

    let editor: Protyle | undefined;
    try {
      editor = protyle.getInstance?.();
    } catch (error) {
      console.warn("[left-fold-button] 获取编辑器实例失败：", error);
    }
    if (!editor) {
      try {
        editor = getAllEditor().find((item) => item.protyle === protyle);
      } catch {
        // 忽略，下面统一处理
      }
    }
    if (!editor || typeof editor.transaction !== "function") {
      console.warn("[left-fold-button] 当前编辑器不支持事务接口，跳过挂载");
      return;
    }

    // 独立覆盖层：绝对定位在 .protyle 内，不参与文档流，不影响任何原生布局
    const layer = document.createElement("div");
    layer.className = "sfb-gutter-layer";
    protyleElement.appendChild(layer);

    let state!: EditorState;
    const observer = new MutationObserver((records) => {
      this.handleMutations(state, records);
    });
    const gutterObserver = new MutationObserver(() => {
      this.scheduleMirrorSync(state);
    });

    state = {
      protyle,
      editor,
      wysiwyg,
      content,
      layer,
      observer,
      gutterObserver,
      gutterEl: null,
      buttons: new Map(),
      pendingFold: new Map(),
      arrowHoverId: null,
      activeId: null,
      lastScrollTop: content.scrollTop,
      refreshRaf: 0,
      mirrorRaf: 0,
      destroyed: false,
      disposers: [],
    };
    this.states.set(protyle, state);
    this.ensureGutterObserver(state);

    // 只监听块级结构变化与折叠相关属性，不监听文本输入，避免打字时重绘
    observer.observe(wysiwyg, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["fold", "data-type", "data-subtype", "data-node-id"],
    });

    if (typeof ResizeObserver !== "undefined") {
      const resizeObserver = new ResizeObserver(() => {
        this.scheduleRefresh(state);
      });
      resizeObserver.observe(wysiwyg);
      resizeObserver.observe(protyleElement);
      state.resizeObserver = resizeObserver;
    }

    const onScroll = (): void => {
      // 折叠导致块高度变化时，浏览器可能派发 scrollTop 未变化的 scroll 事件；
      // 只有真正滚动才清除悬停锁定，避免刚点完展开箭头就在鼠标下消失。
      const nextScrollTop = state.content.scrollTop;
      if (nextScrollTop !== state.lastScrollTop) {
        state.lastScrollTop = nextScrollTop;
        state.arrowHoverId = null;
      }
      this.scheduleMirrorSync(state);
    };
    content.addEventListener("scroll", onScroll, { passive: true });
    protyleElement.addEventListener("scroll", onScroll, { passive: true });
    state.disposers.push(() => {
      content.removeEventListener("scroll", onScroll);
      protyleElement.removeEventListener("scroll", onScroll);
    });

    const onWindowResize = (): void => this.scheduleRefresh(state);
    window.addEventListener("resize", onWindowResize, { passive: true });
    state.disposers.push(() => window.removeEventListener("resize", onWindowResize));

    // 事件委托：点击左侧箭头，阻止冒泡/默认行为，不打断编辑器选区
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Element | null;
      if (target?.closest?.(".sfb-toggle")) {
        event.preventDefault();
      }
    };
    const onClick = (event: MouseEvent): void => {
      const target = event.target as Element | null;
      const button = target?.closest?.<HTMLButtonElement>(".sfb-toggle");
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      const id = button.dataset.nodeId;
      if (id) this.toggleBlock(state, id);
    };
    layer.addEventListener("mousedown", onMouseDown);
    layer.addEventListener("click", onClick);
    state.disposers.push(() => {
      layer.removeEventListener("mousedown", onMouseDown);
      layer.removeEventListener("click", onClick);
    });

    // 悬停显隐完全镜像原生 gutter：插件不再自己按几何位置判断首行。
    // pointermove 只负责记录“鼠标是否停在插件箭头上”，并在下一帧复核原生块标状态。
    const onPointerMove = (event: PointerEvent): void => {
      this.handlePointerMove(state, event);
    };
    const onPointerLeave = (): void => {
      state.arrowHoverId = null;
      this.scheduleMirrorSync(state);
    };
    protyleElement.addEventListener("pointermove", onPointerMove, { passive: true });
    protyleElement.addEventListener("pointerleave", onPointerLeave);
    state.disposers.push(() => {
      protyleElement.removeEventListener("pointermove", onPointerMove);
      protyleElement.removeEventListener("pointerleave", onPointerLeave);
    });

    this.scheduleRefresh(state);
  }

  private detachEditor(protyle: IProtyle): void {
    const state = this.states.get(protyle);
    if (!state) return;
    state.destroyed = true;
    this.states.delete(protyle);

    state.observer.disconnect();
    state.gutterObserver.disconnect();
    state.resizeObserver?.disconnect();
    for (const field of ["refreshRaf", "mirrorRaf"] as const) {
      if (state[field]) cancelAnimationFrame(state[field]);
      state[field] = 0;
    }
    for (const dispose of state.disposers) {
      try {
        dispose();
      } catch {
        // 清理阶段忽略单个监听器异常
      }
    }
    state.buttons.clear();
    state.pendingFold.clear();
    state.layer.remove();
  }

  // ---------------------------------------------------------------------------
  // DOM 变化处理：仅响应块结构变化与 fold 属性变化
  // ---------------------------------------------------------------------------

  private handleMutations(state: EditorState, records: MutationRecord[]): void {
    if (state.destroyed) return;
    let structureChanged = false;
    let attributesChanged = false;

    for (const record of records) {
      if (record.type === "attributes") {
        if (
          record.attributeName === "fold" ||
          record.attributeName === "data-type" ||
          record.attributeName === "data-subtype"
        ) {
          attributesChanged = true;
        }
        continue;
      }
      if (record.type === "childList") {
        if (
          this.containsBlockNode(record.addedNodes) ||
          this.containsBlockNode(record.removedNodes)
        ) {
          structureChanged = true;
        }
      }
    }

    if (!structureChanged && !attributesChanged) return;
    this.scheduleRefresh(state);
  }

  private containsBlockNode(nodes: NodeList): boolean {
    for (const node of Array.from(nodes)) {
      if (!(node instanceof Element)) continue;
      if (node.hasAttribute("data-node-id")) return true;
      if (node.querySelector("[data-node-id]")) return true;
    }
    return false;
  }

  private scheduleRefresh(state: EditorState): void {
    if (state.destroyed || state.refreshRaf) return;
    state.refreshRaf = requestAnimationFrame(() => {
      state.refreshRaf = 0;
      if (state.destroyed) return;
      this.refresh(state);
    });
  }

  private scheduleMirrorSync(state: EditorState): void {
    if (state.destroyed || state.mirrorRaf) return;
    state.mirrorRaf = requestAnimationFrame(() => {
      state.mirrorRaf = 0;
      if (state.destroyed) return;
      this.syncMirror(state);
    });
  }

  // ---------------------------------------------------------------------------
  // 核心渲染：维护可折叠块按钮；显隐与位置由原生 gutter 的实时状态决定
  // ---------------------------------------------------------------------------

  private refresh(state: EditorState): void {
    if (state.destroyed || !this.enabled) return;
    const { protyle, wysiwyg } = state;
    const protyleElement = protyle.element;

    // 页面刷新后编辑器 DOM 被整体替换时，重新挂载
    if (
      !protyleElement.isConnected ||
      !wysiwyg.isConnected ||
      protyle.wysiwyg?.element !== wysiwyg
    ) {
      this.detachEditor(protyle);
      this.attachEditor(protyle);
      return;
    }

    if (state.layer.parentElement !== protyleElement) {
      protyleElement.appendChild(state.layer);
    }
    this.ensureGutterObserver(state);

    const protyleRect = protyleElement.getBoundingClientRect();
    const contentRect = state.content.getBoundingClientRect();
    if (
      protyleRect.width <= 0 ||
      protyleRect.height <= 0 ||
      contentRect.width <= 0 ||
      contentRect.height <= 0
    ) {
      // 非当前标签页/隐藏编辑器：保留按钮，可见时 ResizeObserver 会再次刷新
      state.layer.style.display = "none";
      state.arrowHoverId = null;
      this.setActiveRecord(state, null);
      return;
    }
    state.layer.style.display = "";

    const candidates = wysiwyg.querySelectorAll<HTMLElement>(FOLDABLE_SELECTOR);
    const nextIds = new Set<string>();

    for (const el of Array.from(candidates)) {
      const id = el.getAttribute("data-node-id");
      const type = el.getAttribute("data-type") as FoldableType | null;
      if (!id || !type || !this.customTypes.has(type)) continue;
      if (!this.isMainEditorBlock(el, wysiwyg)) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (!this.hasFoldableChildren(el, type)) continue;

      nextIds.add(id);
      let record = state.buttons.get(id);
      if (!record || !record.button.isConnected) {
        const button = this.createButton(id, type);
        state.layer.appendChild(button);
        record = { button, el, type, id };
        state.buttons.set(id, record);
      }
      record.el = el;
      record.type = type;

      // 处理乐观状态：若 DOM 已追上目标状态，清除 pending 并同步真实状态
      let displayFolded = el.getAttribute("fold") === "1";
      const pending = state.pendingFold.get(id);
      if (pending) {
        if (pending.folded === displayFolded) {
          state.pendingFold.delete(id);
        } else if (performance.now() < pending.until) {
          displayFolded = pending.folded;
        } else {
          state.pendingFold.delete(id);
        }
      }
      this.updateButtonAppearance(record.button, displayFolded);
    }

    // 移除已经不再可折叠/已删除的块对应按钮
    for (const [id, record] of Array.from(state.buttons.entries())) {
      if (!nextIds.has(id)) {
        if (state.activeId === id) state.activeId = null;
        if (state.arrowHoverId === id) state.arrowHoverId = null;
        record.button.remove();
        state.buttons.delete(id);
        state.pendingFold.delete(id);
      }
    }

    this.syncMirror(state);
  }

  private createButton(id: string, type: FoldableType): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    // 复用思源 ariaLabel 机制：使用原生 .tooltip 样式与 500ms 延迟，而不是浏览器默认 title 提示
    button.className = "sfb-toggle ariaLabel";
    button.tabIndex = -1;
    button.draggable = false;
    button.dataset.nodeId = id;
    button.dataset.blockType = type;
    button.dataset.delay = "500";
    button.dataset.position = "4west";

    // 复用思源原生折叠按钮的 #iconPlay SVG 图标，保证字形、大小、颜色完全一致
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "sfb-toggle__icon");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttributeNS(XLINK_NS, "xlink:href", "#iconPlay");
    svg.appendChild(use);
    button.appendChild(svg);
    return button;
  }

  private updateButtonAppearance(button: HTMLButtonElement, folded: boolean): void {
    const label = folded
      ? this.t("expandBlock", "展开")
      : this.t("collapseBlock", "折叠");
    button.dataset.folded = folded ? "true" : "false";
    button.setAttribute("aria-expanded", folded ? "false" : "true");
    button.setAttribute("aria-label", label);
    button.removeAttribute("title");
  }

  // ---------------------------------------------------------------------------
  // 原生 gutter 镜像：原生实际显示首行块标时显示箭头，否则隐藏
  // ---------------------------------------------------------------------------

  private ensureGutterObserver(state: EditorState): void {
    const gutterEl =
      state.protyle.gutter?.element ??
      state.protyle.element?.querySelector<HTMLElement>(".protyle-gutters") ??
      null;
    if (gutterEl === state.gutterEl) return;
    state.gutterObserver.disconnect();
    state.gutterEl = gutterEl;
    if (gutterEl) {
      state.gutterObserver.observe(gutterEl, {
        attributes: true,
        attributeFilter: ["class", "style"],
        childList: true,
        subtree: true,
      });
    }
  }

  private getVisibleNativeButtons(element: HTMLElement): HTMLElement[] {
    const style = window.getComputedStyle(element);
    if (
      element.classList.contains("fn__none") ||
      style.display === "none" ||
      style.visibility === "hidden"
    ) {
      return [];
    }
    return Array.from(
      element.querySelectorAll<HTMLElement>("button[data-node-id][data-type]"),
    ).filter((button) => {
      const rect = button.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const buttonStyle = window.getComputedStyle(button);
      return (
        buttonStyle.display !== "none" &&
        buttonStyle.visibility !== "hidden" &&
        buttonStyle.opacity !== "0"
      );
    });
  }

  private getFoldableChildren(el: HTMLElement, type: FoldableType): HTMLElement[] {
    if (type === "NodeCallout") {
      return Array.from(
        el.querySelectorAll<HTMLElement>(
          ":scope > .callout-content > [data-node-id]",
        ),
      );
    }
    return Array.from(el.querySelectorAll<HTMLElement>(":scope > [data-node-id]"));
  }

  private findParentNativeButton(
    record: ButtonRecord,
    visibleButtons: HTMLElement[],
  ): HTMLElement | null {
    return (
      visibleButtons.find(
        (button) =>
          button.getAttribute("data-node-id") === record.id &&
          button.getAttribute("data-type") === record.type,
      ) ?? null
    );
  }

  /**
   * 判断原生 gutter 是否正在显示该块的“首行态”：
   * 可见父级块标 + 首个子块块标；若原生只显示父级块标且没有其他直接子块块标，也视为首行态。
   */
  private getNativeFirstLine(
    record: ButtonRecord,
    visibleButtons: HTMLElement[],
  ): { parentButton: HTMLElement | null; firstLine: boolean } {
    const parentButton = this.findParentNativeButton(record, visibleButtons);
    if (!parentButton) return { parentButton: null, firstLine: false };

    const children = this.getFoldableChildren(record.el, record.type);
    const first = children[0];
    if (!first) return { parentButton, firstLine: true };

    const firstId = first.getAttribute("data-node-id");
    const firstType = first.getAttribute("data-type");
    if (
      firstId &&
      firstType &&
      visibleButtons.some(
        (button) =>
          button.getAttribute("data-node-id") === firstId &&
          button.getAttribute("data-type") === firstType,
      )
    ) {
      return { parentButton, firstLine: true };
    }

    const childIds = new Set<string>();
    for (const child of children) {
      const childId = child.getAttribute("data-node-id");
      if (childId) childIds.add(childId);
    }
    const hasVisibleChild = visibleButtons.some((button) =>
      childIds.has(button.getAttribute("data-node-id") ?? ""),
    );
    return { parentButton, firstLine: !hasVisibleChild };
  }

  private findMirroredRecord(
    state: EditorState,
    visibleButtons: HTMLElement[],
  ): { record: ButtonRecord; parentButton: HTMLElement } | null {
    if (visibleButtons.length === 0) return null;
    for (const record of state.buttons.values()) {
      if (!record.el.isConnected) continue;
      const stateInfo = this.getNativeFirstLine(record, visibleButtons);
      if (stateInfo.firstLine && stateInfo.parentButton) {
        return { record, parentButton: stateInfo.parentButton };
      }
    }
    return null;
  }

  private setActiveRecord(state: EditorState, id: string | null): void {
    const nextId = id && state.buttons.has(id) ? id : null;
    if (state.activeId === nextId) return;

    if (state.activeId) {
      state.buttons.get(state.activeId)?.button.classList.remove("sfb-toggle--active");
    }
    state.activeId = nextId;
    if (nextId) {
      state.buttons.get(nextId)?.button.classList.add("sfb-toggle--active");
    }
  }

  private positionButton(
    state: EditorState,
    record: ButtonRecord,
    parentButton: HTMLElement | null,
  ): void {
    if (!parentButton) return;
    const layerRect = state.layer.getBoundingClientRect();
    const parentRect = parentButton.getBoundingClientRect();
    if (parentRect.width <= 0 || parentRect.height <= 0) return;

    // 箭头悬停底色（20×20）与原生父级块标悬停底色之间保持 2px 间距，
    // 与原生相邻块标按钮（如引述块 99 与段落 ¶）的悬停底色间距一致
    const parentHoverInset = Math.max(0, (parentRect.width - NATIVE_HOVER_SIZE) / 2);
    const buttonHoverOverflow = (NATIVE_HOVER_SIZE - BUTTON_WIDTH) / 2;
    const left =
      parentRect.left -
      layerRect.left +
      parentHoverInset -
      NATIVE_HOVER_SIZE -
      NATIVE_HOVER_GAP +
      buttonHoverOverflow;
    const top =
      parentRect.top - layerRect.top + (parentRect.height - BUTTON_HEIGHT) / 2;
    record.button.style.left = `${left}px`;
    record.button.style.top = `${top}px`;
  }

  /**
   * 唯一的显示判定入口：
   * - 未锁定：完全跟随原生 gutter 当前显示的首行块标；
   * - 鼠标停在插件箭头上：锁定当前块，并在原生 gutter 隐藏时补一次原生渲染；
   * - 其余所有几何边界（块间隙、折叠块底部、原生块标、插入 + 号、后续行）不再单独判断。
   */
  private syncMirror(state: EditorState): void {
    if (state.destroyed || !this.enabled) return;
    const protyleElement = state.protyle.element;
    if (!protyleElement?.isConnected) return;
    this.ensureGutterObserver(state);

    const gutterEl = state.gutterEl;
    let visibleButtons =
      gutterEl && gutterEl.isConnected
        ? this.getVisibleNativeButtons(gutterEl)
        : [];

    const locked = state.arrowHoverId
      ? state.buttons.get(state.arrowHoverId)
      : undefined;

    if (locked?.el.isConnected) {
      let firstLine = this.getNativeFirstLine(locked, visibleButtons);
      if (!firstLine.firstLine) {
        this.ensureNativeGutterForRecord(state, locked);
        visibleButtons =
          gutterEl && gutterEl.isConnected
            ? this.getVisibleNativeButtons(gutterEl)
            : [];
        firstLine = this.getNativeFirstLine(locked, visibleButtons);
      }
      this.setActiveRecord(state, locked.id);
      this.positionButton(state, locked, firstLine.parentButton);
      return;
    }

    const mirrored = this.findMirroredRecord(state, visibleButtons);
    if (!mirrored) {
      this.setActiveRecord(state, null);
      return;
    }
    this.setActiveRecord(state, mirrored.record.id);
    this.positionButton(state, mirrored.record, mirrored.parentButton);
  }

  /** 仅在鼠标停到插件箭头上时调用：让原生 gutter 继续显示该块的首行块标 */
  private ensureNativeGutterForRecord(state: EditorState, record: ButtonRecord): void {
    if (state.destroyed || !this.enabled) return;
    const gutter = state.protyle.gutter;
    const element = gutter?.element ?? state.gutterEl;
    if (!gutter || !element?.isConnected) return;

    const first = this.getFoldableChildren(record.el, record.type)[0] ?? record.el;
    const wasHidden = element.classList.contains("fn__none");
    if (wasHidden) element.classList.remove("fn__none");
    try {
      gutter.render(state.protyle, first, first);
      if (this.getVisibleNativeButtons(element).length === 0 && wasHidden) {
        element.classList.add("fn__none");
      }
    } catch (error) {
      if (wasHidden) element.classList.add("fn__none");
      console.warn("[left-fold-button] 同步原生 gutter 失败：", error);
    }
  }

  private handlePointerMove(state: EditorState, event: PointerEvent): void {
    if (state.destroyed) return;
    const target = event.target instanceof Element ? event.target : null;
    const toggle = target?.closest<HTMLElement>(".sfb-toggle");
    let nextHoverId: string | null = null;
    if (toggle && state.layer.contains(toggle)) {
      const id = toggle.getAttribute("data-node-id");
      if (id && state.buttons.has(id)) nextHoverId = id;
    }
    state.arrowHoverId = nextHoverId;
    // pointermove 早于原生 mousemove 派发；下一帧（以及 gutter 变化时）按原生最终 DOM 同步
    this.scheduleMirrorSync(state);
  }

  // ---------------------------------------------------------------------------
  // 可折叠块判定（仅处理原生没有折叠箭头的块）
  // ---------------------------------------------------------------------------

  private isMainEditorBlock(el: HTMLElement, root: HTMLElement): boolean {
    const closestWysiwyg = el.closest(".protyle-wysiwyg");
    if (closestWysiwyg !== root) return false;
    // 表格单元格、数据库、嵌入块内部不适合套用编辑器左侧 gutter
    if (el.closest(".table__cell-rich, .av, .protyle-lite-fragment")) return false;
    const embed = el.closest('[data-type="NodeBlockQueryEmbed"]');
    if (embed && embed !== el && root.contains(embed)) return false;
    return true;
  }

  private hasFoldableChildren(el: HTMLElement, type: FoldableType): boolean {
    const children = this.getFoldableChildren(el, type);
    if (type === "NodeCallout") return children.length >= 1;
    if (type === "NodeBlockquote" || type === "NodeSuperBlock") {
      return children.length >= 2;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 折叠切换：直接提交思源官方事务，本地即时生效并自动进入撤销栈
  // ---------------------------------------------------------------------------

  private toggleBlock(state: EditorState, id: string): void {
    if (state.destroyed || !this.enabled) return;
    const record = state.buttons.get(id);
    if (!record || !record.el.isConnected) return;

    const type = record.el.getAttribute("data-type") as FoldableType | null;
    if (!type || !this.customTypes.has(type)) return;

    const currentFolded = record.button.dataset.folded === "true";
    const targetFolded = !currentFolded;

    // 乐观更新箭头，防止事务往返期间出现视觉回跳
    state.pendingFold.set(id, {
      folded: targetFolded,
      until: performance.now() + 1300,
    });
    this.updateButtonAppearance(record.button, targetFolded);

    // 非标题块使用 setAttrs 写入/清除 fold 属性，与思源原生折叠状态保持一致
    const foldData = (folded: boolean): IOperation =>
      ({
        action: "setAttrs",
        id,
        data: JSON.stringify({ fold: folded ? "1" : "" }),
      }) as unknown as IOperation;
    const undoOperations = [foldData(!targetFolded)];

    try {
      const result = state.editor.transaction(
        [foldData(targetFolded)],
        undoOperations,
      ) as unknown;
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch((error: unknown) => {
          this.handleToggleError(state, id, error);
        });
      }
    } catch (error) {
      this.handleToggleError(state, id, error);
      return;
    }

    // 事务和原生 gutter 更新后按镜像状态校正
    this.scheduleMirrorSync(state);

    // 兜底：若事务异常未触发 DOM 变化，稍后按真实 DOM 状态回正箭头
    window.setTimeout(() => {
      if (state.destroyed) return;
      const pending = state.pendingFold.get(id);
      if (pending && pending.folded === targetFolded) {
        state.pendingFold.delete(id);
        this.scheduleRefresh(state);
      }
      if (state.arrowHoverId === id) this.scheduleMirrorSync(state);
    }, 1350);
  }

  private handleToggleError(state: EditorState, id: string, error: unknown): void {
    console.error("[left-fold-button] 切换折叠状态失败：", error);
    if (state.destroyed) return;
    state.pendingFold.delete(id);
    const record = state.buttons.get(id);
    if (record) {
      const folded = record.el.getAttribute("fold") === "1";
      this.updateButtonAppearance(record.button, folded);
    }
    showMessage(this.t("foldFailed", "切换折叠状态失败"));
  }
}