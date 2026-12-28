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
  /** 鼠标停在“已让位”的箭头上时锁定让位，避免原生 gutter 消失后箭头从鼠标下方移走 */
  hoverBlockId: string | null;
  /** 当前原生 gutter 图标实际占用到的自定义块 id（由 MutationObserver + 几何检测同步） */
  nativeOverlapIds: Set<string>;
  refreshRaf: number;
  trackRaf: number;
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
        "为原生未提供折叠箭头的块（引述块、超级块，以及旧版中的提示块）显示与原生标题折叠箭头同样式、同位置的按钮；标题、列表项继续使用思源原生折叠。",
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
      nativeOverlapIds: new Set(),
      refreshRaf: 0,
      trackRaf: 0,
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
      // 滚动时鼠标相对块的位置已经变化，清除让位状态，避免箭头停在旧位置
      this.setHoverBlock(state, null);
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

    // 悬停避让：
    // 1) 原生 gutter 图标是否占用箭头原位，由 syncNativeOverlap 按真实几何判断；
    // 2) pointermove 只负责“鼠标停在已让位箭头上时锁定位置”，避免原生图标刚消失时
    //    箭头从鼠标下方弹回原位导致点不到。
    const onPointerMove = (event: PointerEvent): void => {
      this.handlePointerMove(state, event);
    };
    const onPointerLeave = (): void => {
      this.setHoverBlock(state, null);
    };
    protyleElement.addEventListener("pointermove", onPointerMove, { passive: true });
    protyleElement.addEventListener("pointerleave", onPointerLeave);

    // 原生 gutter 的显示/隐藏/重排都会修改其 DOM 或内联样式（包括 3.9.1 的插入竖线、
    // 下方插入块 + 号以及带延迟的隐藏），用 MutationObserver 事件驱动同步，不做轮询。
    const gutterElement = protyleElement.querySelector<HTMLElement>(".protyle-gutters");
    let gutterObserver: MutationObserver | null = null;
    if (gutterElement) {
      gutterObserver = new MutationObserver(() => this.syncNativeOverlap(state));
      gutterObserver.observe(gutterElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class"],
      });
    }
    state.disposers.push(() => {
      protyleElement.removeEventListener("pointermove", onPointerMove);
      protyleElement.removeEventListener("pointerleave", onPointerLeave);
      gutterObserver?.disconnect();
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
      // 滚动/重排后按钮位置变化，按最新几何重新同步一次避让状态
      this.syncNativeOverlap(state);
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
        state.nativeOverlapIds.delete(id);
        if (state.hoverBlockId === id) state.hoverBlockId = null;
      }
    }

    state.layer.classList.toggle("sfb-gutter-layer--empty", nextIds.size === 0);
    this.updateTrack(state);
    // 按钮位置更新后，立刻按原生 gutter 当前可见图标重新同步让位状态
    this.syncNativeOverlap(state);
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
  // 悬停避让：让原生块标、子块标始终保留各自的位置和功能
  // ---------------------------------------------------------------------------

  /** 思源“完整块标/常显 gutter”模式：原生图标一直显示，箭头需要常驻左侧空槽 */
  private isFullGutter(): boolean {
    const appearance = (
      window as unknown as {
        siyuan?: { config?: { appearance?: { fullGutter?: boolean; blockGutterMode?: boolean } } };
      }
    ).siyuan?.config?.appearance;
    return Boolean(appearance?.fullGutter ?? appearance?.blockGutterMode);
  }

  /** 刷新单个箭头的让位状态：原生图标占用原位、鼠标锁定或常显 gutter 模式时左移 */
  private updateButtonDodge(state: EditorState, record: ButtonRecord): void {
    const shouldDodge =
      state.hoverBlockId === record.id ||
      state.nativeOverlapIds.has(record.id) ||
      this.isFullGutter();
    record.button.classList.toggle("sfb-toggle--dodge", shouldDodge);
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

  /**
   * 根据原生 gutter 图标的真实可见几何，计算哪些自定义块的箭头原位被占用。
   * 只要原生图标（块标、子块标，以及 3.9.1 的插入竖线/下方插入块 + 号）横向落在
   * 箭头原位（354~370px）且纵向同一行，就让该行箭头左移，因此无论原生 gutter 是
   * 悬停显示、切到插入 + 号还是延迟隐藏，都不会出现箭头与原生图标重叠。
   */
  private syncNativeOverlap(state: EditorState): void {
    if (state.destroyed) return;
    const nextIds = new Set<string>();
    const gutters = state.protyle.element.querySelector<HTMLElement>(".protyle-gutters");
    const layerVisible = state.layer.style.display !== "none";

    if (gutters && layerVisible && state.buttons.size > 0) {
      const layerRect = state.layer.getBoundingClientRect();
      const nativeRects: DOMRect[] = [];
      for (const nativeButton of Array.from(gutters.querySelectorAll<HTMLElement>("button"))) {
        if (nativeButton.offsetWidth === 0 || nativeButton.offsetHeight === 0) continue;
        const style = getComputedStyle(nativeButton);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const rect = nativeButton.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) nativeRects.push(rect);
      }

      if (nativeRects.length > 0) {
        for (const [id, record] of state.buttons) {
          const buttonRect = record.button.getBoundingClientRect();
          if (buttonRect.height <= 0) continue;
          // 用 style.left 计算“原位”横坐标：transform 让位不会影响这里的判断，避免状态抖动
          const normalLeft = layerRect.left + parseFloat(record.button.style.left || "0");
          const normalRight = normalLeft + buttonRect.width;
          const overlaps = nativeRects.some((nativeRect) => {
            const verticalOverlap =
              Math.min(buttonRect.bottom, nativeRect.bottom) -
              Math.max(buttonRect.top, nativeRect.top);
            if (verticalOverlap <= 4) return false;
            const horizontalOverlap =
              Math.min(normalRight, nativeRect.right) -
              Math.max(normalLeft, nativeRect.left);
            return horizontalOverlap > 4;
          });
          if (overlaps) nextIds.add(id);
        }
      }
    }

    const changed = new Set<string>();
    for (const id of state.nativeOverlapIds) {
      if (!nextIds.has(id)) changed.add(id);
    }
    for (const id of nextIds) {
      if (!state.nativeOverlapIds.has(id)) changed.add(id);
    }
    if (changed.size === 0) return;

    state.nativeOverlapIds = nextIds;
    for (const id of changed) {
      const record = state.buttons.get(id);
      if (record) this.updateButtonDodge(state, record);
    }
  }

  /** pointermove 只维护“鼠标位于已让位箭头上”的锁定；原生图标占用由 MutationObserver 驱动 */
  private handlePointerMove(state: EditorState, event: PointerEvent): void {
    if (state.destroyed) return;
    const target = event.target;
    if (!(target instanceof Element)) {
      this.setHoverBlock(state, null);
      return;
    }

    const toggle = target.closest<HTMLElement>(".sfb-toggle");
    if (toggle && state.layer.contains(toggle) && toggle.classList.contains("sfb-toggle--dodge")) {
      // 鼠标从原生图标一侧移到已经让位的箭头上：锁定让位，保证箭头不会从光标下弹走
      const id = toggle.getAttribute("data-node-id");
      if (id && state.buttons.has(id)) {
        this.setHoverBlock(state, id);
        return;
      }
    }
    // 其他位置（包括从左侧空白处直接移到原位箭头上）：不锁定，保持原位可点击；
    // 若原生图标实际显示并占用原位，syncNativeOverlap 会单独触发避让
    this.setHoverBlock(state, null);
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