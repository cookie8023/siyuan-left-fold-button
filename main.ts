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
 * 自定义折叠按钮的尺寸与位置，完全对齐思源原生 gutter 折叠按钮：
 * - 按钮 16×34（padding: 4px 3px）
 * - SVG 宽 10px、高 1.625em
 * - 位于块内容左侧 20px 处（块标右侧、正文左侧）
 */
const BUTTON_HEIGHT = 34;
const BUTTON_OFFSET_LEFT = 20;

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

interface NativeSyncRequest {
  recordId: string;
  childEl: HTMLElement;
}

interface EditorState {
  protyle: IProtyle;
  editor: Protyle;
  wysiwyg: HTMLElement;
  content: HTMLElement;
  layer: HTMLElement;
  track: HTMLElement;
  observer: MutationObserver;
  resizeObserver?: ResizeObserver;
  buttons: Map<string, ButtonRecord>;
  /** 点击按钮后的短暂乐观状态，等待 DOM/事务落盘期间避免箭头回跳 */
  pendingFold: Map<string, PendingFold>;
  /** 鼠标停在当前显示的箭头上时锁定显隐，避免原生 gutter 隐藏后箭头从鼠标下方消失 */
  hoverBlockId: string | null;
  /** 当前指针所在行对应的可折叠块 id（由 pointermove 按内容或行位置解析） */
  hoverTargetId: string | null;
  /** 指针位于块边框/空隙等非内容区域时，待同步给原生 gutter 的目标子块 */
  nativeSyncRequest: NativeSyncRequest | null;
  /** 最近一次指针位置，用于在原生 gutter 更新后按最终 DOM 重新核对悬停目标 */
  pointerX: number | null;
  pointerY: number | null;
  /** 上一次已知的滚动位置，用于区分真实滚动与折叠高度变化触发的同位置 scroll 事件 */
  lastScrollTop: number;
  refreshRaf: number;
  trackRaf: number;
  gutterSyncRaf: number;
  hoverRecheckRaf: number;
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
    this.configureCustomTypes();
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

  private configureCustomTypes(): void {
    this.customTypes = new Set<FoldableType>([
      "NodeBlockquote",
      "NodeCallout",
      "NodeSuperBlock",
    ]);
    if (this.compareKernelVersion("3.9.1") >= 0) {
      // 思源 3.9.1 起原生 gutter 已为提示块（NodeCallout）提供折叠按钮，不再重复添加
      this.customTypes.delete("NodeCallout");
    }
  }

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
        "为原生未提供折叠箭头的块（引述块、超级块，以及旧版中的提示块）启用悬停折叠按钮：默认隐藏，悬停到块上时显示与原生标题折叠箭头同样式的按钮；标题、列表项继续使用思源原生折叠。",
      ),
      direction: "row",
      createActionElement: () => {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.className = "b3-switch sfb-setting-switch";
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
    layer.dataset.sfbLayer = "true";
    const track = document.createElement("div");
    track.className = "sfb-gutter-track";
    layer.appendChild(track);
    protyleElement.appendChild(layer);

    let state!: EditorState;
    const observer = new MutationObserver((records) => {
      this.handleMutations(state, records);
    });

    state = {
      protyle,
      editor,
      wysiwyg,
      content,
      layer,
      track,
      observer,
      buttons: new Map(),
      pendingFold: new Map(),
      hoverBlockId: null,
      hoverTargetId: null,
      nativeSyncRequest: null,
      pointerX: null,
      pointerY: null,
      lastScrollTop: content.scrollTop,
      refreshRaf: 0,
      trackRaf: 0,
      gutterSyncRaf: 0,
      hoverRecheckRaf: 0,
      destroyed: false,
      disposers: [],
    };
    this.states.set(protyle, state);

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
      // 只有真正滚动才清除悬停状态，避免刚点完展开箭头就在鼠标下消失。
      const nextScrollTop = state.content.scrollTop;
      if (nextScrollTop !== state.lastScrollTop) {
        state.lastScrollTop = nextScrollTop;
        this.resetPointerTracking(state);
        this.setHoverBlock(state, null);
        this.setHoverTarget(state, null);
        this.setNativeSyncRequest(state, null);
      }
      this.scheduleTrackUpdate(state);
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

    // 悬停显示：
    // 箭头默认隐藏，仅当指针悬停在受支持的可折叠块行（块内容、原生块标或左侧空槽）时显示，
    // 并固定落在原生块标左侧的空槽（304~320px），不遮挡原生块标、子块标、插入竖线和 + 号。
    // pointermove 只负责维护当前悬停行与“鼠标停在箭头上”的锁定，完全事件驱动，无轮询。
    const onPointerMove = (event: PointerEvent): void => {
      this.handlePointerMove(state, event);
    };
    const onPointerLeave = (): void => {
      this.resetPointerTracking(state);
      this.setHoverBlock(state, null);
      this.setHoverTarget(state, null);
      this.setNativeSyncRequest(state, null);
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
    state.resizeObserver?.disconnect();
    if (state.refreshRaf) cancelAnimationFrame(state.refreshRaf);
    if (state.trackRaf) cancelAnimationFrame(state.trackRaf);
    if (state.gutterSyncRaf) cancelAnimationFrame(state.gutterSyncRaf);
    if (state.hoverRecheckRaf) cancelAnimationFrame(state.hoverRecheckRaf);
    state.pointerX = null;
    state.pointerY = null;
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

  private scheduleTrackUpdate(state: EditorState): void {
    if (state.destroyed || state.trackRaf) return;
    state.trackRaf = requestAnimationFrame(() => {
      state.trackRaf = 0;
      if (state.destroyed) return;
      this.updateTrack(state);
    });
  }

  // ---------------------------------------------------------------------------
  // 核心渲染：计算位置、复用按钮、同步箭头状态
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
      this.setHoverBlock(state, null);
      return;
    }
    state.layer.style.display = "";

    const scrollTop = state.content.scrollTop;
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
      const folded = el.getAttribute("fold") === "1";
      const centerY = this.getAnchorCenterY(el, type, rect);
      const baseY = centerY - contentRect.top + scrollTop;

      // 图标位置与原生标题折叠箭头一致：紧贴块内容左侧 20px（块标右侧）
      const leftPx = Math.max(protyleRect.left + 2, rect.left - BUTTON_OFFSET_LEFT);
      const left = leftPx - protyleRect.left;

      let record = state.buttons.get(id);
      if (!record || !record.button.isConnected) {
        const button = this.createButton(id, type);
        state.track.appendChild(button);
        record = { button, el, type, id };
        state.buttons.set(id, record);
      }
      record.el = el;
      record.type = type;

      record.button.style.left = `${left}px`;
      record.button.style.top = `${baseY - BUTTON_HEIGHT / 2}px`;
      this.updateButtonDodge(state, record);

      // 处理乐观状态：若 DOM 已追上目标状态，清除 pending 并同步真实状态
      let displayFolded = folded;
      const pending = state.pendingFold.get(id);
      if (pending) {
        if (pending.folded === folded) {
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
        record.button.remove();
        state.buttons.delete(id);
        state.pendingFold.delete(id);
        if (state.hoverBlockId === id) state.hoverBlockId = null;
        if (state.hoverTargetId === id) state.hoverTargetId = null;
      }
    }

    state.layer.classList.toggle("sfb-gutter-layer--empty", nextIds.size === 0);
    this.updateTrack(state);
  }

  private createButton(id: string, type: FoldableType): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sfb-toggle";
    button.tabIndex = -1;
    button.draggable = false;
    button.dataset.nodeId = id;
    button.dataset.blockType = type;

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
    button.title = label;
  }

  private updateTrack(state: EditorState): void {
    if (state.destroyed) return;
    const protyleElement = state.protyle.element;
    const protyleRect = protyleElement.getBoundingClientRect();
    const contentRect = state.content.getBoundingClientRect();
    if (contentRect.width <= 0 || contentRect.height <= 0) return;

    // 覆盖层相对 .protyle 定位，内容滚动时只需平移 track，无需逐个重算按钮位置
    const offset =
      contentRect.top -
      protyleRect.top +
      (protyleElement.scrollTop || 0) -
      state.content.scrollTop;
    state.track.style.transform = `translate3d(0, ${offset}px, 0)`;
  }

  // ---------------------------------------------------------------------------
  // 悬停显示：默认隐藏箭头，仅在悬停到受支持块所在行时显示在原生块标左侧空槽
  // ---------------------------------------------------------------------------

  /** 刷新单个箭头的显隐与位置：仅当前悬停行或指针停留的箭头显示，并固定在原生图标左侧空槽 */
  private updateButtonDodge(state: EditorState, record: ButtonRecord): void {
    const active =
      state.hoverBlockId === record.id || state.hoverTargetId === record.id;
    // --active 控制显隐与可点击，--dodge 负责左移到原生块标左侧空槽（304~320px）
    record.button.classList.toggle("sfb-toggle--active", active);
    record.button.classList.toggle("sfb-toggle--dodge", active);
    // 指针停在箭头上时，折叠/展开事务可能把原生 gutter 隐藏；
    // 主动让原生 gutter 重新渲染，保持“折叠箭头 + 原生块标”始终同时显示。
    if (active && state.hoverBlockId === record.id) {
      this.scheduleNativeGutterSync(state);
    }
  }

  private scheduleNativeGutterSync(state: EditorState): void {
    if (state.destroyed || state.gutterSyncRaf) return;
    state.gutterSyncRaf = requestAnimationFrame(() => {
      state.gutterSyncRaf = 0;
      if (state.destroyed) return;
      const request = state.nativeSyncRequest;
      state.nativeSyncRequest = null;
      if (request) {
        const record = state.buttons.get(request.recordId);
        if (record && record.el.isConnected && request.childEl.isConnected) {
          this.syncNativeGutterToChild(state, record, request.childEl);
        }
      }
      this.ensureNativeGutterVisible(state);
    });
  }

  private setNativeSyncRequest(
    state: EditorState,
    request: NativeSyncRequest | null,
  ): void {
    state.nativeSyncRequest = request;
    if (request) this.scheduleNativeGutterSync(state);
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

  /**
   * 让原生 gutter 与插件箭头显示同一行：
   * - 首行：必须显示父级块标（如引述块的 99）和首个子块标；
   * - 后续子块：只显示该子块标，不保留上一行的父级块标；
   * - 原生已经显示目标行时不重复 render，避免无谓重绘。
   */
  private syncNativeGutterToChild(
    state: EditorState,
    record: ButtonRecord,
    childEl: HTMLElement,
  ): void {
    if (state.destroyed || !this.enabled) return;
    const gutter = state.protyle.gutter;
    const element = gutter?.element;
    if (!gutter || !element || !element.isConnected) return;

    const first = record.el.querySelector<HTMLElement>(":scope > [data-node-id]");
    const isFirst = !first || childEl === first;
    const buttons = this.getVisibleNativeButtons(element);
    const hasParent = buttons.some(
      (button) =>
        button.getAttribute("data-node-id") === record.id &&
        button.getAttribute("data-type") === record.type,
    );
    const childId = childEl.getAttribute("data-node-id");
    const childType = childEl.getAttribute("data-type");
    const hasChild =
      !!childId &&
      buttons.some(
        (button) =>
          button.getAttribute("data-node-id") === childId &&
          button.getAttribute("data-type") === childType,
      );

    if (record.type === "NodeCallout") {
      // 旧版提示块的原生 gutter 可能没有父级折叠块标，只按内容子块判断是否已显示
      const blockIds = new Set<string>([record.id]);
      record.el.querySelectorAll<HTMLElement>("[data-node-id]").forEach((node) => {
        const nodeId = node.getAttribute("data-node-id");
        if (nodeId) blockIds.add(nodeId);
      });
      const hasCurrentBlockButton = buttons.some((button) =>
        blockIds.has(button.getAttribute("data-node-id") ?? ""),
      );
      if (hasCurrentBlockButton) return;
    } else if (isFirst) {
      if (hasParent) return;
    } else if (!hasParent && (hasChild || buttons.length === 0)) {
      return;
    }

    const target = isFirst ? (first ?? childEl) : childEl;
    const wasHidden = element.classList.contains("fn__none");
    if (wasHidden) element.classList.remove("fn__none");
    try {
      gutter.render(state.protyle, target, target);
      if (!element.querySelector("button") && wasHidden) {
        element.classList.add("fn__none");
      }
    } catch (error) {
      if (wasHidden) element.classList.add("fn__none");
      console.warn("[left-fold-button] 同步原生 gutter 失败：", error);
    }
  }

  /**
   * 指针停留在插件箭头上时，若原生 gutter 被折叠事务隐藏或只剩子块标，
   * 调用思源原生 gutter.render 重新显示当前块的原生块标，避免只剩折叠箭头。
   */
  private ensureNativeGutterVisible(state: EditorState): void {
    if (state.destroyed || !this.enabled) return;
    const id = state.hoverBlockId;
    if (!id) return;
    const record = state.buttons.get(id);
    if (!record || !record.el.isConnected) return;
    const target =
      record.el.querySelector<HTMLElement>(":scope > [data-node-id]") ?? record.el;
    this.syncNativeGutterToChild(state, record, target);
  }

  private setHoverBlock(state: EditorState, id: string | null): void {
    const nextId = id && state.buttons.has(id) ? id : null;
    if (state.hoverBlockId === nextId) return;

    const previousId = state.hoverBlockId;
    state.hoverBlockId = nextId;

    if (previousId) {
      const previous = state.buttons.get(previousId);
      if (previous) this.updateButtonDodge(state, previous);
    }
    if (nextId) {
      const next = state.buttons.get(nextId);
      if (next) this.updateButtonDodge(state, next);
    }
  }

  private setHoverTarget(state: EditorState, id: string | null): void {
    const nextId = id && state.buttons.has(id) ? id : null;
    if (state.hoverTargetId === nextId) return;

    const previousId = state.hoverTargetId;
    state.hoverTargetId = nextId;

    if (previousId) {
      const previous = state.buttons.get(previousId);
      if (previous) this.updateButtonDodge(state, previous);
    }
    if (nextId) {
      const next = state.buttons.get(nextId);
      if (next) this.updateButtonDodge(state, next);
    }
  }

  /**
   * 指针位于原生 gutter（块标、上下插入短横线、上方/下方插入块 + 号）时，
   * 以原生 gutter 当前实际显示的原生块标为准，而不是只看指针的纵向位置：
   * - 显示父级块标 + 首个子块标（首行）时，插件箭头也显示；
   * - 只显示后续子块标（后续行）时，插件箭头隐藏；
   * - 悬停在“上方插入块 / 下方插入块”+ 号上时，原生块标仍停留在首行，
   *   此时插件箭头同样保持显示，避免与原生块标不同步。
   */
  private findButtonIdForNativeGutter(
    state: EditorState,
    gutterEl: HTMLElement,
  ): string | null {
    const buttons = this.getVisibleNativeButtons(gutterEl);
    if (buttons.length === 0) return null;

    for (const record of state.buttons.values()) {
      if (!record.button.isConnected || !record.el.isConnected) continue;
      const hasParent = buttons.some(
        (button) =>
          button.getAttribute("data-node-id") === record.id &&
          button.getAttribute("data-type") === record.type,
      );
      if (!hasParent) continue;

      if (record.type === "NodeCallout") {
        // 旧版提示块的原生 gutter 只显示父级块标，无需再匹配内容子块
        return record.id;
      }

      const first = record.el.querySelector<HTMLElement>(
        ":scope > [data-node-id]",
      );
      if (!first) return buttons.length === 1 ? record.id : null;
      const firstId = first.getAttribute("data-node-id");
      const firstType = first.getAttribute("data-type");
      const hasFirstChild = buttons.some(
        (button) =>
          button.getAttribute("data-node-id") === firstId &&
          button.getAttribute("data-type") === firstType,
      );
      if (hasFirstChild || buttons.length === 1) return record.id;
    }
    return null;
  }

  /** 指针位于内容左侧空槽时，按按钮原位的横向空槽范围 + 纵向行范围匹配 */
  private findButtonIdInLeftSlot(
    state: EditorState,
    clientX: number,
    clientY: number,
  ): string | null {
    let bestId: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    const layerLeft = state.layer.getBoundingClientRect().left;
    for (const [id, record] of state.buttons) {
      if (!record.button.isConnected) continue;
      const rect = record.button.getBoundingClientRect();
      if (rect.height <= 0) continue;
      // 用 style.left 还原箭头未左移时的横坐标，左移空槽位于其左侧 50px（304~320px）；
      // 向右覆盖到块左边界，包含原生块标与引述竖线之间的窄缝（370~374px）
      const normalLeft = layerLeft + parseFloat(record.button.style.left || "0");
      const blockRect = record.el.getBoundingClientRect();
      if (clientX < normalLeft - 80 || clientX > blockRect.left) continue;
      // 纵向覆盖块顶部到首行底部（含首行上方内边距），与“首行悬停”判定保持一致
      if (clientY < blockRect.top || clientY > rect.bottom) continue;
      const distance = Math.abs(rect.top + rect.height / 2 - clientY);
      if (distance < bestDistance) {
        bestId = id;
        bestDistance = distance;
      }
    }
    return bestId;
  }

  /** 清空指针位置追踪并取消待执行的悬停复核 */
  private resetPointerTracking(state: EditorState): void {
    state.pointerX = null;
    state.pointerY = null;
    if (state.hoverRecheckRaf) {
      cancelAnimationFrame(state.hoverRecheckRaf);
      state.hoverRecheckRaf = 0;
    }
  }

  /** 指针移动：立即更新悬停目标，并在下一帧按原生 gutter 更新后的最终 DOM 复核一次 */
  private handlePointerMove(state: EditorState, event: PointerEvent): void {
    if (state.destroyed) return;
    state.pointerX = event.clientX;
    state.pointerY = event.clientY;
    this.updateHoverTarget(state, event.target, event.clientX, event.clientY);

    // pointermove 早于原生 mousemove 派发，此时原生 gutter 可能还是上一行的块标；
    // 在下一帧（原生 gutter 已完成更新）用 elementFromPoint 重新走一遍同一套判定，
    // 保证“折叠箭头 + 原生块标（含上方/下方插入块 + 号）”始终同时出现、同时隐藏。
    if (state.hoverRecheckRaf) return;
    state.hoverRecheckRaf = requestAnimationFrame(() => {
      state.hoverRecheckRaf = 0;
      if (
        state.destroyed ||
        state.pointerX === null ||
        state.pointerY === null
      ) {
        return;
      }
      const hit = document.elementFromPoint(state.pointerX, state.pointerY);
      if (!hit || !state.protyle.element.contains(hit)) return;
      this.updateHoverTarget(state, hit, state.pointerX, state.pointerY);
    });
  }

  /** 按给定指针目标解析当前悬停行与需要同步的原生 gutter 行 */
  private updateHoverTarget(
    state: EditorState,
    target: EventTarget | null,
    clientX: number,
    clientY: number,
  ): void {
    if (state.destroyed) return;
    if (!(target instanceof Element)) {
      this.setHoverBlock(state, null);
      this.setHoverTarget(state, null);
      this.setNativeSyncRequest(state, null);
      return;
    }

    // 每次移动先清空上一次的原生同步请求，只有当前落点需要时才重新设置
    this.setNativeSyncRequest(state, null);

    const toggle = target.closest<HTMLElement>(".sfb-toggle");
    if (toggle && state.layer.contains(toggle)) {
      const id = toggle.getAttribute("data-node-id");
      if (id && state.buttons.has(id)) {
        this.setHoverBlock(state, id);
        this.setHoverTarget(state, id);
        return;
      }
    }

    this.setHoverBlock(state, null);

    // 指针位于原生 gutter 时必须先于块选择器处理：
    // 原生块标按钮自身也带 data-node-id / data-type="NodeBlockquote"，
    // 若先按块选择器匹配会误把它当成块元素，导致悬停原生 99 图标时插件箭头消失。
    if (target.closest(".protyle-gutters")) {
      const gutterEl = target.closest<HTMLElement>(".protyle-gutters");
      this.setHoverTarget(
        state,
        gutterEl ? this.findButtonIdForNativeGutter(state, gutterEl) : null,
      );
      return;
    }

    // 指针位于可折叠块内容、边框或内边距上：从内到外取最近一个由插件负责的可折叠块
    let block = target.closest<HTMLElement>(FOLDABLE_SELECTOR);
    while (block) {
      const id = block.getAttribute("data-node-id");
      if (id && state.buttons.has(id)) {
        const record = state.buttons.get(id)!;
        const type = record.type;
        const first = record.el.querySelector<HTMLElement>(
          ":scope > [data-node-id]",
        );

        if (type !== "NodeCallout") {
          // 直接落在首个子块内容上：立即显示，继续交给原生 gutter 自行刷新
          if (first && first.contains(target)) {
            this.setHoverTarget(state, id);
            return;
          }
          // 落在后续直接子块内容上：不显示箭头，原生只显示该子块自己的块标
          if (this.findDirectChildContaining(record.el, target)) {
            this.setHoverTarget(state, null);
            return;
          }
        }

        // 落在块自身边框/内边距、或提示块标题区：按首行范围判定，
        // 并把原生 gutter 同步到同一行（首行显示父级块标 + 首个子块标；后续行只显示该子块标）
        const hit = this.isFirstLineHit(record.el, type, target, clientY);
        this.setHoverTarget(state, hit ? id : null);
        if (type !== "NodeCallout") {
          const desired = hit ? first : this.findChildAtY(record, clientY);
          if (desired) {
            this.setNativeSyncRequest(state, { recordId: id, childEl: desired });
          }
        }
        return;
      }
      block = block.parentElement?.closest<HTMLElement>(FOLDABLE_SELECTOR) ?? null;
    }

    // 指针位于空白区域（左侧空槽、原生块标与竖线之间的窄缝、行间空隙）：
    // 注意 .protyle-wysiwyg 自身也带文档的 data-node-id，不能把它当普通内容块排除。
    const blockAncestor = target.closest("[data-node-id]");
    const inContentBlock =
      !!blockAncestor &&
      blockAncestor !== state.wysiwyg &&
      state.wysiwyg.contains(blockAncestor);
    if (!inContentBlock) {
      const slotId = this.findButtonIdInLeftSlot(state, clientX, clientY);
      if (slotId) {
        this.setHoverTarget(state, slotId);
        const record = state.buttons.get(slotId);
        if (record) {
          const first = record.el.querySelector<HTMLElement>(
            ":scope > [data-node-id]",
          );
          if (first) {
            this.setNativeSyncRequest(state, { recordId: slotId, childEl: first });
          }
        }
        return;
      }

      this.setHoverTarget(state, null);
      const row = this.findRecordRowAtLeftZone(state, clientX, clientY);
      if (row) {
        this.setNativeSyncRequest(state, {
          recordId: row.record.id,
          childEl: row.childEl,
        });
      }
      return;
    }

    this.setHoverTarget(state, null);
  }

  private findDirectChildContaining(
    el: HTMLElement,
    target: Element,
  ): HTMLElement | null {
    for (const child of Array.from(
      el.querySelectorAll<HTMLElement>(":scope > [data-node-id]"),
    )) {
      if (child.contains(target)) return child;
    }
    return null;
  }

  private findChildAtY(record: ButtonRecord, clientY: number): HTMLElement | null {
    const children = Array.from(
      record.el.querySelectorAll<HTMLElement>(":scope > [data-node-id]"),
    ).filter((child) => {
      const rect = child.getBoundingClientRect();
      return rect.height > 0 && window.getComputedStyle(child).display !== "none";
    });
    if (children.length === 0) return null;

    for (const child of children) {
      const rect = child.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) return child;
    }

    // 落在两个子块之间的空隙：优先取下方紧邻的子块（符合“离开首行即进入下一行”的阅读顺序）；
    // 若位于最后一个子块之后，则取最后一个子块。
    let nextChild: HTMLElement | null = null;
    let nextTop = Number.POSITIVE_INFINITY;
    let lastChild = children[0];
    let lastBottom = Number.NEGATIVE_INFINITY;
    for (const child of children) {
      const rect = child.getBoundingClientRect();
      if (rect.top > clientY && rect.top < nextTop) {
        nextChild = child;
        nextTop = rect.top;
      }
      if (rect.bottom > lastBottom) {
        lastChild = child;
        lastBottom = rect.bottom;
      }
    }
    return nextChild ?? lastChild;
  }

  private findRecordRowAtLeftZone(
    state: EditorState,
    clientX: number,
    clientY: number,
  ): { record: ButtonRecord; childEl: HTMLElement } | null {
    const layerLeft = state.layer.getBoundingClientRect().left;
    for (const record of state.buttons.values()) {
      if (!record.button.isConnected || !record.el.isConnected) continue;
      const buttonRect = record.button.getBoundingClientRect();
      if (buttonRect.height <= 0) continue;
      const blockRect = record.el.getBoundingClientRect();
      if (blockRect.height <= 0) continue;
      if (clientY < blockRect.top || clientY > blockRect.bottom) continue;

      const normalLeft =
        layerLeft + parseFloat(record.button.style.left || "0");
      if (clientX < normalLeft - 80 || clientX > blockRect.left) continue;

      const childEl = this.findChildAtY(record, clientY);
      if (childEl) return { record, childEl };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // 可折叠块判定（仅处理原生没有折叠箭头的块）
  // ---------------------------------------------------------------------------

  /**
   * 判断指针是否位于块的首行区域：
   * - 引述块 / 超级块：仅首个内容子块（首行及其自动换行）命中，后续子块不命中；
   * - 提示块：仅标题行（.callout-info）命中；旧版无标题行时取首个内容子块。
   * 与原生块标仅悬停首行时显示的行为保持一致。
   */
  private isFirstLineHit(
    el: HTMLElement,
    type: FoldableType,
    target: Element,
    clientY: number,
  ): boolean {
    const inRectY = (rect: DOMRect): boolean =>
      rect.height > 0 && clientY >= rect.top && clientY <= rect.bottom;

    if (type === "NodeCallout") {
      const info = el.querySelector<HTMLElement>(":scope > .callout-info");
      if (info) {
        if (info.contains(target)) return true;
        if (target !== el) return false;
        const infoRect = info.getBoundingClientRect();
        return inRectY(infoRect);
      }
      const first = el.querySelector<HTMLElement>(
        ":scope > .callout-content > [data-node-id]",
      );
      if (!first) return false;
      if (first.contains(target)) return true;
      if (target !== el) return false;
      return inRectY(first.getBoundingClientRect());
    }

    const first = el.querySelector<HTMLElement>(":scope > [data-node-id]");
    if (!first) return false;
    if (first.contains(target)) return true;

    // 指针落在其他子块（例如超级块另一列、引述块后续段落）内时直接判定不命中；
    // 落在块自身的边框/内边距上时，按首行范围兜底（含首行上方内边距），
    // 并同步原生 gutter 到同一行，保证箭头与原生块标同时出现、同时隐藏。
    let current: Element | null = target;
    while (current && current !== el) {
      if (current.parentElement === el) return false;
      current = current.parentElement;
    }
    const firstRect = first.getBoundingClientRect();
    const blockRect = el.getBoundingClientRect();
    return (
      firstRect.height > 0 &&
      clientY >= blockRect.top &&
      clientY <= firstRect.bottom
    );
  }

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
    switch (type) {
      case "NodeBlockquote":
        // 引述块折叠后隐藏第二个及之后的子块，至少需要两个子块才有折叠效果
        return el.querySelectorAll(":scope > [data-node-id]").length >= 2;
      case "NodeCallout":
        // 提示块折叠后隐藏整个 .callout-content，至少有一个内容子块即可
        return (
          el.querySelectorAll(":scope > .callout-content > [data-node-id]").length >= 1
        );
      case "NodeSuperBlock":
        // 与思源原生可折叠判定一致：超级块至少两个子块
        return el.querySelectorAll(":scope > [data-node-id]").length >= 2;
      default:
        return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 垂直对齐：箭头中心对齐块的首行/块标中心，与原生 gutter 图标一致
  // ---------------------------------------------------------------------------

  private getAnchorCenterY(el: HTMLElement, type: FoldableType, rect: DOMRect): number {
    if (type === "NodeCallout") {
      const info = el.querySelector<HTMLElement>(":scope > .callout-info");
      if (info) {
        const infoRect = info.getBoundingClientRect();
        if (infoRect.height > 0) return infoRect.top + infoRect.height / 2;
      }
      return rect.top + Math.min(19, rect.height / 2);
    }

    // 引述块 / 超级块：对齐首个可见子块的首行
    const first = el.querySelector<HTMLElement>(":scope > [data-node-id]");
    if (first) {
      const firstRect = first.getBoundingClientRect();
      if (firstRect.height > 0) {
        return firstRect.top + Math.min(firstRect.height / 2, 20);
      }
    }
    return rect.top + Math.min(19, rect.height / 2);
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
    const doOperations = [
      {
        action: "setAttrs",
        id,
        data: JSON.stringify({ fold: targetFolded ? "1" : "" }),
      } as unknown as IOperation,
    ];
    const undoOperations = [
      {
        action: "setAttrs",
        id,
        data: JSON.stringify({ fold: targetFolded ? "" : "1" }),
      } as unknown as IOperation,
    ];

    try {
      const result = state.editor.transaction(doOperations, undoOperations) as unknown;
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch((error: unknown) => {
          this.handleToggleError(state, id, error);
        });
      }
    } catch (error) {
      this.handleToggleError(state, id, error);
      return;
    }

    // 兜底：若事务异常未触发 DOM 变化，稍后按真实 DOM 状态回正箭头
    window.setTimeout(() => {
      if (state.destroyed) return;
      const pending = state.pendingFold.get(id);
      if (pending && pending.folded === targetFolded) {
        state.pendingFold.delete(id);
        this.scheduleRefresh(state);
      }
      // 折叠事务完成后原生 gutter 可能延迟隐藏，多次轻量补同步，确保指针仍在箭头上时原生块标不消失
      if (state.hoverBlockId === id) this.scheduleNativeGutterSync(state);
    }, 1350);

    for (const delay of [80, 220, 400]) {
      window.setTimeout(() => {
        if (state.destroyed || state.hoverBlockId !== id) return;
        this.scheduleNativeGutterSync(state);
      }, delay);
    }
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