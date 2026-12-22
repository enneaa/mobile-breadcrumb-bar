/**
 * 移动端「桌面风格」面包屑 v0.6.8
 *
 * 数据：/api/block/getBlockBreadcrumb（全局面包屑开启时再合并 /api/filetree/getDocPaths，按 rootID 缓存）
 * 渲染：对齐内核 app/src/protyle/breadcrumb/index.ts 的 render()：
 *   - 类名 protyle-breadcrumb__item / __text / __arrow（同一套 SCSS）
 *   - 当前项：!showAll ? block.parentID : block.id
 *   - hideIcon 按项判断（hideBreadcrumbs && name 非空）
 *   - 首项 / 单项 style="max-width:none"
 *   - 箭头点击 = 打开该项的下级块菜单（调用内核 protyle.breadcrumb.openItemChildren）
 * 刷新：优先走 API，不抢焦点，随光标移动实时刷新
 * 性能：不使用全局 MutationObserver（只观察 #editor 直接子节点 + selectionchange + 轻量轮询）；
 *       路径未变时只切 --active 不重建 DOM；rAF 后测量单行；请求取消与竞态校验；文档路径缓存；
 *       同步重入保护；页面隐藏时暂停
 * 回退：API 不可用且软键盘收起时，借用官方移动端路径菜单
 * 跳转：data-node-id 项调用插件 API openMobileFileById 聚焦；data-global-type 项交给内核点击处理
 * 设置：插件设置直接控制「显示面包屑图标」「全局面包屑」，不跟随思源设置
 */
const {Plugin, Setting, openMobileFileById, Constants, Menu} = require("siyuan");

const BAR_CLASS = "protyle-breadcrumb__bar";
const READY_CLASS = "sy-bc-ready";
const SYNC_FLAG = "sy-bc-syncing";
const PATH_MENU_NAME = "breadcrumb-mobile-path";
const ROOT_SELECTOR = ".protyle-breadcrumb";
const MENU_BUTTON = ':scope > button[data-type="mobile-menu"]';
const BLOCK_SELECTOR = '[data-type^="Node"][data-node-id]';
const SYNC_DEBOUNCE = 250;
const POLL_INTERVAL = 1000;
const MENU_TIMEOUT = 3000;

module.exports = class MobileBreadcrumbBar extends Plugin {
    constructor(options) {
        super(options);
        this.disposed = false;
        this.editorObserver = null;
        this.editorObserverTarget = null;
        this.syncTimer = 0;
        this.pollTimer = 0;
        this.states = new WeakMap();
        this.bars = new Set();
        this.appId = Math.random().toString(36).substring(8);
        // schema：配置结构版本，改结构时在此加迁移分支
        this.settings = {globalBreadcrumb: false, showBreadcrumbIcons: true, schema: 1};
        this.setting = null;
        this.globalCheckbox = null;
        this.iconCheckbox = null;
        this.docPathCache = null;
        this.abortController = null;
        this.appearanceBars = new Set();
        this.appearanceFrame = 0;
        this.documentMenuToken = 0;
        this.lastCursorBlockID = "";
        this.rendering = false;
        this.syncing = false;
        this.pendingSync = false;
        this.onSelectionChange = () => this.scheduleSync();
        this.onDocumentClick = (event) => this.handleClick(event);
        this.onDocumentCaptureClick = (event) => this.handleGlobalClick(event);
        this.onKeyDown = (event) => this.handleKeyDown(event);
        this.onVisibilityChange = () => {
            if (!document.hidden) {
                this.scheduleSync();
            }
        };
    }

    onload() {
        this.disposed = false;
        try {
            this.setting = new Setting({
                confirmCallback: () => {
                    if (this.iconCheckbox) {
                        this.settings.showBreadcrumbIcons = this.iconCheckbox.checked;
                    }
                    if (this.globalCheckbox) {
                        this.settings.globalBreadcrumb = this.globalCheckbox.checked;
                    }
                    void this.saveData("settings", this.settings).then(() => {
                        this.bumpSignature();
                        this.scheduleSync();
                    });
                },
            });
            this.setting.addItem({
                title: this.i18nText("showBreadcrumbIcons", "显示面包屑图标"),
                description: this.i18nText("showBreadcrumbIconsDesc", "控制路径项是否显示文档与块图标（无名称的当前项仍保留图标用于识别）。此选项由插件设置直接控制，不跟随思源设置。"),
                createActionElement: () => {
                    const input = document.createElement("input");
                    input.type = "checkbox";
                    input.className = "b3-switch fn__flex-center";
                    input.checked = this.isBreadcrumbIconsShown();
                    this.iconCheckbox = input;
                    return input;
                },
            });
            this.setting.addItem({
                title: this.i18nText("globalBreadcrumb", "全局面包屑"),
                description: this.i18nText("globalBreadcrumbDesc", "在路径条最前面显示笔记本与父文档。此选项由插件设置直接控制，不跟随思源设置。"),
                createActionElement: () => {
                    const input = document.createElement("input");
                    input.type = "checkbox";
                    input.className = "b3-switch fn__flex-center";
                    input.checked = this.isGlobalEnabled();
                    this.globalCheckbox = input;
                    return input;
                },
            });
        } catch (error) {
            console.warn("[sy-bc] 创建设置失败", error);
        }
        void this.loadData("settings").then((data) => {
            if (data) {
                if (typeof data.globalBreadcrumb === "boolean") {
                    this.settings.globalBreadcrumb = data.globalBreadcrumb;
                }
                if (typeof data.showBreadcrumbIcons === "boolean") {
                    this.settings.showBreadcrumbIcons = data.showBreadcrumbIcons;
                }
                // 旧存档没有 schema：字段向后兼容，补写一次版本号即可（幂等）
                if (data.schema !== this.settings.schema) {
                    void this.saveData("settings", this.settings).then(() => {});
                }
            }
            if (this.globalCheckbox) {
                this.globalCheckbox.checked = this.settings.globalBreadcrumb === true;
            }
            if (this.iconCheckbox) {
                this.iconCheckbox.checked = this.settings.showBreadcrumbIcons !== false;
            }
            this.bumpSignature();
            this.scheduleSync();
        }).catch(() => {});
    }

    onLayoutReady() {
        if (this.disposed) {
            return;
        }
        console.info("[sy-bc] onLayoutReady v0.6.8");
        this.observeEditor();
        document.addEventListener("selectionchange", this.onSelectionChange);
        document.addEventListener("click", this.onDocumentClick);
        document.addEventListener("click", this.onDocumentCaptureClick, true);
        document.addEventListener("keydown", this.onKeyDown);
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        this.pollTimer = window.setInterval(() => {
            this.observeEditor();
            this.scheduleSync();
        }, POLL_INTERVAL);
        this.scheduleSync();
    }

    onunload() {
        this.disposed = true;
        if (this.editorObserver) {
            this.editorObserver.disconnect();
            this.editorObserver = null;
        }
        this.editorObserverTarget = null;
        window.clearTimeout(this.syncTimer);
        window.clearInterval(this.pollTimer);
        if (this.appearanceFrame) {
            window.cancelAnimationFrame(this.appearanceFrame);
            this.appearanceFrame = 0;
        }
        this.appearanceBars.clear();
        document.removeEventListener("selectionchange", this.onSelectionChange);
        document.removeEventListener("click", this.onDocumentClick);
        document.removeEventListener("click", this.onDocumentCaptureClick, true);
        document.removeEventListener("keydown", this.onKeyDown);
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        if (this.abortController) {
            try {
                this.abortController.abort();
            } catch (error) {
                // 忽略
            }
            this.abortController = null;
        }
        document.documentElement.classList.remove(SYNC_FLAG);
        this.bars.forEach((bar) => {
            const root = bar.parentElement;
            bar.remove();
            if (root) {
                root.classList.remove(READY_CLASS);
            }
        });
        this.bars.clear();
        this.docPathCache = null;
    }

    // 只观察 #editor 的直接子节点（不做 subtree），避免全页 MutationObserver 带来的开销
    observeEditor() {
        if (this.disposed) {
            return;
        }
        const editor = document.getElementById("editor");
        if (!editor) {
            return;
        }
        if (this.editorObserverTarget !== editor) {
            if (this.editorObserver) {
                this.editorObserver.disconnect();
            }
            this.editorObserver = new MutationObserver(() => {
                if (!this.rendering) {
                    this.scheduleSync();
                }
            });
            this.editorObserver.observe(editor, {childList: true});
            this.editorObserverTarget = editor;
        }
    }

    bumpSignature() {
        this.states = new WeakMap();
        this.docPathCache = null;
    }

    isGlobalEnabled() {
        return this.settings.globalBreadcrumb === true;
    }

    isBreadcrumbIconsShown() {
        return this.settings.showBreadcrumbIcons !== false;
    }

    isBreadcrumbNotebookAvailable(notebook) {
        const box = (window.siyuan.notebooks || []).find((item) => item.id === notebook);
        return !!box && !box.closed && (!box.encrypted ||
            (box.unlocked && (!box.state || box.state === "Unlocked")));
    }

    // 读取插件当前语言包（this.i18n 由内核按当前语言注入），缺失时回退到内置文案
    i18nText(key, fallback) {
        const value = this.i18n ? this.i18n[key] : "";
        return typeof value === "string" && value !== "" ? value : fallback;
    }

    // ------------------------------------------------------------ 同步调度

    scheduleSync() {
        if (this.disposed) {
            return;
        }
        window.clearTimeout(this.syncTimer);
        this.syncTimer = window.setTimeout(() => {
            void this.syncAll();
        }, SYNC_DEBOUNCE);
    }

    pruneBars() {
        this.bars.forEach((bar) => {
            if (!bar.isConnected) {
                this.bars.delete(bar);
            }
        });
    }

    async syncAll() {
        if (this.disposed || document.hidden) {
            return;
        }
        if (this.syncing) {
            this.pendingSync = true;
            return;
        }
        this.syncing = true;
        try {
            this.pruneBars();
            const roots = this.getRoots();
            for (const root of roots) {
                const state = this.getState(root);
                if (state.busy || !this.isRenderableRoot(root)) {
                    continue;
                }
                const context = this.getContext(root);
                const signature = [
                    context.title,
                    context.blockID,
                    context.currentID,
                    this.isGlobalEnabled() ? "1" : "0",
                    this.isBreadcrumbIconsShown() ? "1" : "0",
                    this.getBreadcrumbDocName() ? "1" : "0",
                ].join("|");
                if (state.built && state.signature === signature) {
                    continue;
                }
                state.busy = true;
                try {
                    const ok = await this.syncRoot(root, context);
                    if (ok) {
                        state.built = true;
                        state.signature = signature;
                        state.lastTitle = context.title;
                    }
                } finally {
                    state.busy = false;
                }
            }
        } finally {
            this.syncing = false;
            if (this.pendingSync) {
                this.pendingSync = false;
                this.scheduleSync();
            }
        }
    }

    getRoots() {
        return Array.from(document.querySelectorAll(ROOT_SELECTOR))
            .filter((root) => root.querySelector(MENU_BUTTON));
    }

    getState(root) {
        let state = this.states.get(root);
        if (!state) {
            state = {busy: false, built: false, signature: "", pathSignature: "", currentID: "", mode: "", lastTitle: ""};
            this.states.set(root, state);
        }
        return state;
    }

    getEditorProtyle() {
        const mobile = window.siyuan && window.siyuan.mobile;
        return mobile && mobile.editor ? mobile.editor.protyle : undefined;
    }

    getContext(root) {
        const element = root.closest(".protyle");
        const protyle = this.getEditorProtyle();
        const notebook = (protyle && protyle.notebookId) ||
            (element ? element.getAttribute("data-notebook-id") : "") || "";
        let rootID = (protyle && protyle.block && protyle.block.rootID) || "";
        let title = "";
        if (element) {
            const titleElement = element.querySelector(".protyle-title");
            if (titleElement) {
                rootID = rootID || (titleElement.getAttribute("data-node-id") || "");
                title = (titleElement.textContent || "").trim();
            }
        }
        if (!title) {
            const toolbarName = document.getElementById("toolbarName");
            if (toolbarName) {
                title = toolbarName.value || "";
            }
        }
        let blockID = element ? this.getCursorBlockID(element) : "";
        if (!blockID) {
            blockID = (protyle && protyle.block && protyle.block.id) || rootID;
        }
        // 记录光标块：点击面包屑时编辑器选区可能已丢失，菜单高亮需要用这个 ID 回溯祖先
        this.lastCursorBlockID = blockID || "";
        // 与内核 render() 一致的当前项判定：!showAll ? block.parentID : block.id
        let currentID = "";
        if (protyle && protyle.block) {
            currentID = protyle.block.showAll ?
                (protyle.block.id || "") : (protyle.block.parentID || "");
        }
        return {notebook, rootID, blockID, currentID, title};
    }

    getCursorBlockID(element) {
        const selection = document.getSelection();
        if (!selection || selection.rangeCount === 0) {
            return "";
        }
        const node = selection.getRangeAt(0).startContainer;
        const target = node.nodeType === 3 ? node.parentElement : node;
        const block = target ? target.closest(BLOCK_SELECTOR) : null;
        if (block && element.contains(block)) {
            return block.getAttribute("data-node-id") || "";
        }
        return "";
    }

    getBreadcrumbDocName() {
        const protyle = this.getEditorProtyle();
        return !!(protyle && protyle.options && protyle.options.render && protyle.options.render.breadcrumbDocName);
    }

    isKeyboardOpen() {
        const toolbar = document.getElementById("keyboardToolbar");
        return !!toolbar && !toolbar.classList.contains("fn__none");
    }

    isMultiSelectMode() {
        const protyle = this.getEditorProtyle();
        return !!(protyle && protyle.toolbar &&
            typeof protyle.toolbar.isMultiSelectMode === "function" &&
            protyle.toolbar.isMultiSelectMode());
    }

    isMobileUi() {
        return !!document.getElementById("sidebar");
    }

    isRenderableRoot(root) {
        const protyle = this.getEditorProtyle();
        if (protyle && protyle.lite) {
            return false;
        }
        const element = root.closest(".protyle");
        return !element || element.getAttribute("disabled-forever") !== "true";
    }

    async syncRoot(root, context) {
        if (!this.isRenderableRoot(root)) {
            return false;
        }
        const state = this.getState(root);
        const forceRefresh = state.built && state.lastTitle !== context.title;
        const options = {
            global: this.isGlobalEnabled(),
            hideIcons: !this.isBreadcrumbIconsShown(),
            breadcrumbDocName: this.getBreadcrumbDocName(),
            currentID: context.currentID,
        };
        const excludeTypes = [];
        if (root.parentElement && root.parentElement.classList.contains("card__block")) {
            // 与内核 render() 一致：闪卡面包屑不能显示答案
            excludeTypes.push("NodeTextMark-mark");
        }
        if (context.rootID) {
            try {
                const paths = await this.getPaths(context.blockID || context.rootID, context.notebook, context.rootID, excludeTypes, forceRefresh);
                if (this.disposed) {
                    return false;
                }
                // 竞态保护：请求期间光标/文档变了，丢弃这次结果，等下一次同步
                const latest = this.getContext(root);
                if (latest.blockID !== context.blockID || latest.rootID !== context.rootID) {
                    return false;
                }
                if (paths.length > 0) {
                    this.renderBar(root, paths, options);
                    return true;
                }
            } catch (error) {
                if (error && error.name === "AbortError") {
                    return false;
                }
                console.warn("[sy-bc] API 渲染失败，回退官方菜单方案", error);
            }
        }
        if (this.isKeyboardOpen()) {
            return false;
        }
        return await this.buildBarFromMenu(root);
    }

    // ------------------------------------------------------------ 数据

    async apiPost(url, data, useAbort = true) {
        const headers = {
            "Content-Type": "application/json",
            "X-SiYuan-App-ID": this.appId,
        };
        const system = window.siyuan && window.siyuan.config && window.siyuan.config.system;
        if (system && system.token) {
            headers.Authorization = "Token " + system.token;
        }
        const init = {
            method: "POST",
            headers,
            body: JSON.stringify(data),
        };
        if (useAbort && this.abortController) {
            init.signal = this.abortController.signal;
        }
        const response = await fetch(url, init);
        if (!response.ok) {
            throw new Error(url + " -> " + response.status);
        }
        return response.json();
    }

    // 文档级路径按 rootID 缓存（光标移动时不再重复请求）
    async getDocPathInfo(notebook, rootID, forceRefresh = false) {
        const cache = this.docPathCache;
        if (!forceRefresh && cache && cache.rootID === rootID && cache.notebook === notebook) {
            return cache.value;
        }
        const pathResponse = await this.apiPost("/api/filetree/getDocPaths",
            {notebook, ids: [rootID], includeIcons: true});
        let value = null;
        if (pathResponse.code === 0 && pathResponse.data && pathResponse.data.documents) {
            const documentPath = pathResponse.data.documents
                .find((item) => item.id === rootID && item.notebook === notebook);
            if (documentPath) {
                value = {documentPath, icons: pathResponse.data.icons || {}};
            }
        }
        this.docPathCache = {rootID, notebook, value};
        return value;
    }

    async getPaths(id, notebook, rootID, excludeTypes = [], forceRefresh = false) {
        if (this.abortController) {
            try {
                this.abortController.abort();
            } catch (error) {
                // 忽略
            }
        }
        this.abortController = typeof AbortController === "function" ? new AbortController() : null;
        const response = await this.apiPost("/api/block/getBlockBreadcrumb", {id, excludeTypes, notebook});
        if (response.code !== 0 || !response.data || response.data.length === 0) {
            return [];
        }
        const blocks = response.data;
        if (!this.isGlobalEnabled() || !notebook || !rootID) {
            return blocks;
        }
        const box = (window.siyuan.notebooks || []).find((item) => item.id === notebook);
        if (!box || box.closed || (box.encrypted &&
            (!box.unlocked || (box.state && box.state !== "Unlocked")))) {
            return blocks;
        }
        try {
            const info = await this.getDocPathInfo(notebook, rootID, forceRefresh);
            if (!info) {
                return blocks;
            }
            const untitled = window.siyuan.languages._kernel[16];
            return this.mergeGlobalBreadcrumb(blocks, info.documentPath, box.name, untitled, box.icon, info.icons);
        } catch (error) {
            console.warn("[sy-bc] 获取全局面包屑失败", error);
            return blocks;
        }
    }

    // 复刻内核 app/src/protyle/breadcrumb/globalPath.ts 的 mergeGlobalBreadcrumb
    mergeGlobalBreadcrumb(blocks, documentPath, notebookName, untitled, notebookIcon, icons) {
        const rootIndex = blocks.findIndex((item) => item.id === documentPath.id);
        if (rootIndex < 0) {
            return blocks;
        }
        const result = [];
        if (documentPath.id !== documentPath.notebook) {
            result.push({
                id: documentPath.notebook, name: this.escapeGlobalHtml(notebookName), type: "NodeNotebook", subType: "",
                globalType: "notebook", icon: notebookIcon,
            });
        }
        (documentPath.segments || []).forEach((segment) => {
            if (segment.id === documentPath.id || segment.id === documentPath.notebook) {
                return;
            }
            result.push({
                id: segment.id, name: this.escapeGlobalHtml(segment.empty ? untitled : segment.text), type: "NodeDocument", subType: "",
                globalType: "document", icon: icons[segment.id],
            });
        });
        const root = blocks[rootIndex];
        const title = documentPath.id === documentPath.notebook ? notebookName :
            ((documentPath.title && documentPath.title.empty) ? untitled :
                (documentPath.title ? documentPath.title.text : ""));
        result.push(Object.assign({}, root, {
            name: this.escapeGlobalHtml(title),
            icon: documentPath.id === documentPath.notebook ? notebookIcon : icons[documentPath.id],
        }));
        blocks.slice(rootIndex + 1).forEach((item) => result.push(item));
        return result;
    }

    // ------------------------------------------------------------ 渲染（对齐内核 render）

    ensureBar(root) {
        let bar = root.querySelector(":scope > ." + BAR_CLASS);
        if (!bar) {
            bar = document.createElement("div");
            bar.className = BAR_CLASS;
            const space = root.querySelector(":scope > .protyle-breadcrumb__space");
            if (space) {
                root.insertBefore(bar, space);
            } else {
                root.appendChild(bar);
            }
            this.bars.add(bar);
        }
        return bar;
    }

    itemContents(item, options) {
        let icon = "";
        if (!options.hideIcon) {
            const customIcon = options.customIcon ? this.getCustomIcon(item.icon) : "";
            if (customIcon) {
                icon = customIcon;
            } else {
                const iconName = item.globalType === "notebook" ? "iconNotebook" :
                    this.getIconByType(item.type, item.subType);
                icon = iconName ? `<svg aria-hidden="true"><use xlink:href="#${iconName}"></use></svg>` : "";
            }
        }
        const name = this.decodeHTML(item.name);
        const text = !options.iconOnly && name ?
            `<span class="protyle-breadcrumb__text" title="${this.escapeAttr(name)}">${this.escapeHTML(name)}</span>` : "";
        return icon + text;
    }

    getAriaLabel(item) {
        const name = this.decodeHTML(item.name || "");
        if (name) {
            return name;
        }
        const languages = (window.siyuan && window.siyuan.languages) || {};
        if (item.type === "NodeDocument") {
            return (languages._kernel && languages._kernel[16]) || "";
        }
        return languages.untitled || "";
    }

    renderBar(root, paths, options) {
        const state = this.getState(root);
        const signature = paths.map((item) => [
            item.id, item.name, item.icon || "", item.type || "", item.globalType || "",
        ].join(":")).join(">") +
            "|" + (options.global ? "1" : "0") +
            (options.hideIcons ? "1" : "0") +
            (options.breadcrumbDocName ? "1" : "0");
        const bar = this.ensureBar(root);
        if (state.pathSignature === signature && state.mode === "api") {
            // 路径没变：只更新当前项高亮，不重建 DOM（避免闪烁与滚动位置跳动）
            if (state.currentID !== (options.currentID || "")) {
                state.currentID = options.currentID || "";
                this.updateActive(bar, options.currentID);
            }
            return;
        }
        state.pathSignature = signature;
        state.currentID = options.currentID || "";
        state.mode = "api";
        const single = paths.length === 1;
        // 当前项与内核一致：!showAll ? block.parentID : block.id
        const activeIndex = options.currentID ? paths.findIndex((item) => item.id === options.currentID) : -1;
        // roving tabindex：当前项（没有当前项时用末项）可被 Tab 聚焦，其余保持 -1
        const focusIndex = activeIndex >= 0 ? activeIndex : paths.length - 1;
        let html = "";
        paths.forEach((item, index) => {
            const isCurrent = activeIndex >= 0 && index === activeIndex;
            const attributes = item.globalType === "notebook" ? 'data-global-type="notebook"' :
                `data-node-id="${this.escapeAttr(item.id)}"${item.globalType ? ' data-global-type="document"' : ""}`;
            const iconOnly = index === 0 && !options.global && !options.breadcrumbDocName;
            const hideIcon = !iconOnly && options.hideIcons && !!(item.name && item.name.trim());
            const maxWidth = (single || index === 0) ? ' style="max-width:none"' : "";
            const ariaLabel = this.getAriaLabel(item);
            html += `<span class="protyle-breadcrumb__item${isCurrent ? " protyle-breadcrumb__item--active" : ""}" ` +
                `${attributes} role="button" tabindex="${index === focusIndex ? "0" : "-1"}" aria-label="${this.escapeAttr(ariaLabel)}"${maxWidth}>` +
                `${this.itemContents(item, {iconOnly, hideIcon, customIcon: options.global})}</span>`;
            if (index !== paths.length - 1) {
                html += `<button class="protyle-breadcrumb__arrow protyle-breadcrumb__arrow--interactive ariaLabel" type="button" ` +
                    `tabindex="-1" aria-label="${this.escapeAttr(window.siyuan.languages.expand || "Expand")}">` +
                    `<svg><use xlink:href="#iconRight"></use></svg></button>`;
            }
        });
        this.rendering = true;
        const previousScrollLeft = bar.scrollLeft;
        try {
            bar.innerHTML = html;
            // 重建 DOM 时浏览器会把 scrollLeft 归零，先恢复旧位置，避免首项在下一帧回跳
            bar.scrollLeft = previousScrollLeft;
            root.classList.add(READY_CLASS);
        } finally {
            this.rendering = false;
        }
        this.applySingleLine(bar);
    }

    updateActive(bar, currentID) {
        const items = Array.from(bar.querySelectorAll(".protyle-breadcrumb__item"));
        let activeIndex = -1;
        items.forEach((item, index) => {
            const isCurrent = !!currentID && item.getAttribute("data-node-id") === currentID;
            item.classList.toggle("protyle-breadcrumb__item--active", isCurrent);
            if (isCurrent) {
                activeIndex = index;
            }
        });
        // roving tabindex：当前项（没有当前项时用末项）可被 Tab 聚焦
        const focusIndex = activeIndex >= 0 ? activeIndex : items.length - 1;
        items.forEach((item, index) => {
            item.setAttribute("tabindex", index === focusIndex ? "0" : "-1");
        });
    }

    // 回退：借用官方移动端路径菜单
    async buildBarFromMenu(root) {
        if (this.isMultiSelectMode()) {
            return false;
        }
        const state = this.getState(root);
        const button = root.querySelector(MENU_BUTTON);
        if (!button) {
            return false;
        }
        document.documentElement.classList.add(SYNC_FLAG);
        try {
            button.click();
            const items = await this.waitMenuItems();
            if (!items || items.length === 0) {
                try {
                    window.siyuan.menus.menu.remove();
                } catch (error) {
                    // 忽略
                }
                return false;
            }
            const bar = this.ensureBar(root);
            this.rendering = true;
            try {
                bar.textContent = "";
                items.forEach((item, index) => {
                    if (index > 0) {
                        bar.appendChild(this.createArrow());
                    }
                    const hasSubmenu = !!item.querySelector(":scope > .b3-menu__submenu");
                    if (hasSubmenu) {
                        item.addEventListener("click", (event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            button.click();
                        });
                    }
                    item.classList.add("sy-bc-item");
                    bar.appendChild(item);
                });
            } finally {
                this.rendering = false;
            }
            try {
                window.siyuan.menus.menu.remove();
            } catch (error) {
                // 忽略
            }
            state.mode = "menu";
            state.pathSignature = "";
            state.currentID = "";
            root.classList.add(READY_CLASS);
            this.applySingleLine(bar);
            return true;
        } catch (error) {
            console.warn("[sy-bc] 构建路径条失败", error);
            return false;
        } finally {
            document.documentElement.classList.remove(SYNC_FLAG);
        }
    }

    createArrow() {
        const arrow = document.createElement("span");
        arrow.className = "protyle-breadcrumb__arrow sy-bc-arrow";
        arrow.setAttribute("aria-hidden", "true");
        arrow.innerHTML = '<svg><use xlink:href="#iconRight"></use></svg>';
        return arrow;
    }

    async waitMenuItems() {
        const menuElement = document.getElementById("commonMenu");
        if (!menuElement) {
            return null;
        }
        const deadline = Date.now() + MENU_TIMEOUT;
        while (Date.now() < deadline) {
            if (menuElement.getAttribute("data-name") === PATH_MENU_NAME) {
                const items = Array.from(menuElement.querySelectorAll(":scope > .b3-menu__items > .b3-menu__item"));
                if (items.length > 0) {
                    return items;
                }
            }
            await this.sleep(40);
        }
        return null;
    }

    sleep(ms) {
        return new Promise((resolve) => window.setTimeout(resolve, ms));
    }

    // 复刻内核 app/src/protyle/breadcrumb/appearance.ts 的单行处理：同帧合并测量，避免逐条读写布局
    applySingleLine(bar) {
        if (!bar) {
            return;
        }
        this.appearanceBars.add(bar);
        if (this.appearanceFrame) {
            return;
        }
        this.appearanceFrame = window.requestAnimationFrame(() => {
            this.appearanceFrame = 0;
            const elements = Array.from(this.appearanceBars).filter((item) => item.isConnected);
            this.appearanceBars.clear();
            if (this.disposed) {
                return;
            }
            elements.forEach((item) => item.classList.remove("protyle-breadcrumb__bar--nowrap"));
            const bars = elements.map((item) => ({
                element: item,
                labels: Array.from(item.querySelectorAll(
                    ".protyle-breadcrumb__text, .sy-bc-item > .b3-menu__label")),
                start: item.closest('[data-type="NodeBlockQueryEmbed"]') ? 1 : 0,
            })).filter((item) => item.labels.length > 0);
            let pending = bars.filter((item) => item.labels.length > 1);
            let guard = 0;
            while (pending.length > 0 && guard < 64) {
                guard++;
                pending = pending.filter((item) => item.element.scrollHeight > 30 &&
                    item.labels.slice(item.start).some((label) =>
                        !label.classList.contains("protyle-breadcrumb__text--ellipsis") &&
                        !label.classList.contains("sy-bc-ellipsis")));
                pending.forEach((item) => {
                    const target = item.labels.slice(item.start).find((label) =>
                        !label.classList.contains("protyle-breadcrumb__text--ellipsis") &&
                        !label.classList.contains("sy-bc-ellipsis"));
                    if (!target) {
                        return;
                    }
                    target.classList.add(target.classList.contains("protyle-breadcrumb__text") ?
                        "protyle-breadcrumb__text--ellipsis" : "sy-bc-ellipsis");
                });
            }
            bars.forEach((item) => item.element.classList.add("protyle-breadcrumb__bar--nowrap"));
            bars.forEach((item) => {
                const bar = item.element;
                const last = bar.lastElementChild;
                if (!last) {
                    return;
                }
                const barRect = bar.getBoundingClientRect();
                const lastRect = last.getBoundingClientRect();
                if (lastRect.right > barRect.right) {
                    bar.scrollLeft = Math.min(
                        bar.scrollWidth - bar.clientWidth,
                        bar.scrollLeft + lastRect.right - barRect.right + 8
                    );
                } else if (lastRect.left < barRect.left) {
                    bar.scrollLeft = Math.max(0, bar.scrollLeft + lastRect.left - barRect.left - 8);
                }
            });
        });
    }

    // ------------------------------------------------------------ 点击（项 / 箭头）

    // 全局面包屑的父文档项/笔记本项/箭头：插件设置与思源设置解耦后，直接管理子文档菜单与打开文档，
    // 不依赖内核 openDocument / genDocumentMenuItems 对思源全局面包屑开关的判断。
    // 与内核 genChildrenMenuItems 一致：面包屑项 + 当前光标块及其祖先，用于菜单里的“当前”高亮
    getCurrentPathIDs(bar) {
        const ids = new Set();
        bar.querySelectorAll(".protyle-breadcrumb__item[data-node-id]").forEach((item) => {
            const id = item.getAttribute("data-node-id");
            if (id) {
                ids.add(id);
            }
        });
        const protyle = this.getEditorProtyle();
        const element = protyle && protyle.wysiwyg ? protyle.wysiwyg.element : null;
        if (element) {
            // 逐个按块 ID 解析为真实 DOM 元素；解析不到时返回 null，不能把 ID 字符串当元素使用
            let currentElement = this.findBlockElement(element, this.lastCursorBlockID);
            if (!currentElement) {
                currentElement = this.findBlockElement(element, this.getCursorBlockID(element));
            }
            while (currentElement) {
                const id = currentElement.getAttribute("data-node-id");
                if (id) {
                    ids.add(id);
                }
                const parent = currentElement.parentElement ? this.closestBlockElement(currentElement.parentElement) : null;
                if (!parent || parent === currentElement) {
                    break;
                }
                currentElement = parent;
            }
        }
        return ids;
    }

    // 在编辑器 DOM 中按块 ID 查找块元素；找不到或位于嵌入块内时返回 null
    findBlockElement(element, blockID) {
        if (!element || !blockID) {
            return null;
        }
        const candidates = element.querySelectorAll(`[data-node-id="${blockID}"]`);
        return Array.from(candidates).find((item) => !item.closest(".protyle-wysiwyg__embed")) || null;
    }

    closestBlockElement(element) {
        let current = element;
        while (current && current !== document.body) {
            if (current.getAttribute && current.getAttribute("data-type") &&
                current.getAttribute("data-type").startsWith("Node") &&
                current.getAttribute("data-node-id")) {
                return current;
            }
            current = current.parentElement;
        }
        return null;
    }

    openDocumentById(docID, notebook) {
        if (!docID) {
            return;
        }
        const protyle = this.getEditorProtyle();
        if (!protyle || protyle.lite) {
            return;
        }
        try {
            void openMobileFileById(this.app, docID, [Constants.CB_GET_HL], undefined,
                notebook || protyle.notebookId);
        } catch (error) {
            console.warn("[sy-bc] 打开文档失败", error);
        }
    }

    async fetchDocumentTreePage(notebook, parentID, offset, revision) {
        const response = await this.apiPost("/api/filetree/listDocTreeRange", {
            notebook,
            parentID,
            offset,
            limit: 64,
            revision,
        }, false);
        if (!response || response.code !== 0 || !response.data) {
            return null;
        }
        return response.data;
    }

    buildDocumentMenuItem(file, notebook, currentPathIDs) {
        const untitled = (window.siyuan.languages._kernel && window.siyuan.languages._kernel[16]) || "";
        const customIcon = this.getCustomIcon(file.icon, "b3-menu__icon protyle-breadcrumb__graphic");
        const mobile = this.isMobileUi();
        const menuItem = {
            id: file.id,
            icon: file.subFileCount > 0 ? "iconFolder" : "iconFile",
            iconHTML: customIcon || undefined,
            label: file.titleEmpty ? this.escapeLabelText(untitled) : this.escapeLabelText(file.name || ""),
            current: currentPathIDs.has(file.id),
            click: file.subFileCount > 0 && mobile ? undefined : () => this.openDocumentById(file.id, notebook),
        };
        if (file.subFileCount > 0) {
            menuItem.loadSubmenu = async () => {
                if (!this.isGlobalEnabled() || !this.isBreadcrumbNotebookAvailable(notebook)) {
                    return [];
                }
                // 子菜单懒加载，与原生 loadSubmenu 行为一致
                const children = await this.buildDocumentMenuItems(notebook, file.id, currentPathIDs);
                if (!mobile) {
                    return children;
                }
                return [{
                    id: "openBy",
                    icon: "iconFile",
                    label: this.escapeLabelText(window.siyuan.languages.openBy || ""),
                    click: () => this.openDocumentById(file.id, notebook),
                }, ...children];
            };
        }
        return menuItem;
    }

    // 与原生 genDocumentMenuItems 一致：首页 64 条 + “加载更多”，子菜单懒加载
    appendDocumentMenuItems(menu, notebook, parentID, currentPathIDs, data, offset, insertBeforeElement) {
        const files = (data.files || []).filter(Boolean);
        const created = [];
        files.forEach((file) => {
            const element = menu.addItem(this.buildDocumentMenuItem(file, notebook, currentPathIDs));
            if (element) {
                created.push(element);
            }
        });
        const nextOffset = offset + files.length;
        const total = typeof data.total === "number" ? data.total : nextOffset;
        if (nextOffset < total && files.length > 0) {
            const moreElement = menu.addItem({
                id: "loadMore",
                icon: "iconMore",
                label: this.escapeLabelText(window.siyuan.languages.loadMore || "Load more"),
                click: (element) => {
                    element.setAttribute("disabled", "disabled");
                    void (async () => {
                        const nextData = await this.fetchDocumentTreePage(notebook, parentID, nextOffset, data.revision || "");
                        if (!nextData || nextData.stale || !element.isConnected) {
                            element.removeAttribute("disabled");
                            return;
                        }
                        const added = this.appendDocumentMenuItems(menu, notebook, parentID, currentPathIDs,
                            nextData, nextOffset, element);
                        added.forEach((child) => element.before(child));
                        element.remove();
                    })();
                    return true;
                },
            });
            if (moreElement) {
                created.push(moreElement);
            }
        }
        if (insertBeforeElement) {
            created.forEach((element) => insertBeforeElement.before(element));
            insertBeforeElement.remove();
        }
        return created;
    }

    async buildDocumentMenuItems(notebook, parentID, currentPathIDs) {
        const files = [];
        let offset = 0;
        let revision = "";
        for (let guard = 0; guard < 20; guard++) {
            const data = await this.fetchDocumentTreePage(notebook, parentID, offset, revision);
            if (!data || data.stale) {
                break;
            }
            const page = (data.files || []).filter(Boolean);
            files.push(...page);
            revision = data.revision || revision;
            offset += page.length;
            const total = typeof data.total === "number" ? data.total : offset;
            if (page.length === 0 || offset >= total) {
                break;
            }
        }
        return files.map((file) => this.buildDocumentMenuItem(file, notebook, currentPathIDs));
    }

    async openDocumentMenu(notebook, parentID, position, currentPathIDs) {
        if (!notebook || !this.isBreadcrumbNotebookAvailable(notebook)) {
            return;
        }
        const menuName = "breadcrumb-children-documents-" + (parentID || notebook);
        // 与原生 toggleMenu 一致：再次点击同一入口时关闭菜单
        const kernelMenu = window.siyuan && window.siyuan.menus ? window.siyuan.menus.menu : null;
        if (kernelMenu) {
            const sameName = kernelMenu.element.getAttribute("data-name") === menuName;
            const visible = !kernelMenu.element.classList.contains("fn__none");
            if (sameName && visible) {
                kernelMenu.remove();
                return;
            }
        }
        const token = ++this.documentMenuToken;
        let data;
        try {
            data = await this.fetchDocumentTreePage(notebook, parentID, 0, "");
        } catch (error) {
            console.warn("[sy-bc] 获取子文档失败", error);
            return;
        }
        if (!data || data.stale) {
            console.warn("[sy-bc] 子文档路径已变更");
            return;
        }
        if (token !== this.documentMenuToken) {
            return;
        }
        // 先取到数据再建菜单，避免并发时污染共享菜单容器
        const menu = new Menu(menuName);
        this.appendDocumentMenuItems(menu, notebook, parentID, currentPathIDs || new Set(), data, 0, null);
        if (token !== this.documentMenuToken) {
            try {
                menu.close();
            } catch (error) {
                // 忽略
            }
            return;
        }
        if (this.isMobileUi()) {
            // 移动端与原生移动端路径菜单一致：全屏列表 + 返回标题栏
            menu.fullscreen("all");
        } else {
            menu.open(position);
        }
    }

    handleGlobalClick(event) {
        if (this.disposed) {
            return;
        }
        const target = event.target;
        if (!target || !target.closest) {
            return;
        }
        const bar = target.closest("." + BAR_CLASS);
        if (!bar) {
            return;
        }
        const root = bar.closest(ROOT_SELECTOR);
        if (!root || !root.classList.contains(READY_CLASS)) {
            return;
        }
        const protyle = this.getEditorProtyle();
        if (!protyle || protyle.lite || this.isMultiSelectMode()) {
            return;
        }
        if (!this.isGlobalEnabled()) {
            return;
        }
        const notebook = protyle.notebookId;
        if (!notebook || !this.isBreadcrumbNotebookAvailable(notebook)) {
            return;
        }
        // 父文档名称：直接打开该文档
        const docItem = target.closest('.protyle-breadcrumb__item[data-global-type="document"]');
        if (docItem && bar.contains(docItem)) {
            const docID = docItem.getAttribute("data-node-id") || "";
            if (!docID) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            this.openDocumentById(docID, notebook);
            return;
        }
        // 笔记本项：展开根文档列表
        const notebookItem = target.closest('.protyle-breadcrumb__item[data-global-type="notebook"]');
        if (notebookItem && bar.contains(notebookItem)) {
            event.preventDefault();
            event.stopPropagation();
            const rect = notebookItem.getBoundingClientRect();
            void this.openDocumentMenu(notebook, "", {
                target: notebookItem, x: rect.left, y: rect.bottom, h: rect.height, isLeft: false,
            }, this.getCurrentPathIDs(bar));
            return;
        }
        // 全局项的箭头：展开子文档列表（父文档列表/根文档列表）
        const arrow = target.closest(".protyle-breadcrumb__arrow");
        if (!arrow || !bar.contains(arrow)) {
            return;
        }
        const item = arrow.previousElementSibling;
        if (!item || !item.classList.contains("protyle-breadcrumb__item")) {
            return;
        }
        const globalType = item.getAttribute("data-global-type");
        if (globalType !== "notebook" && globalType !== "document") {
            return;
        }
        const parentID = globalType === "document" ? (item.getAttribute("data-node-id") || "") : "";
        if (globalType === "document" && !parentID) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const rect = arrow.getBoundingClientRect();
        void this.openDocumentMenu(notebook, parentID, {
            target: arrow, x: rect.left, y: rect.bottom, h: rect.height, isLeft: false,
        }, this.getCurrentPathIDs(bar));
    }

    handleClick(event) {
        if (this.disposed) {
            return;
        }
        const target = event.target;
        if (!target || !target.closest) {
            return;
        }
        const root = target.closest(ROOT_SELECTOR);
        if (!root || !root.classList.contains(READY_CLASS)) {
            return;
        }
        // 箭头：与桌面端一致，展开该项的下级块菜单
        const arrow = target.closest(".protyle-breadcrumb__arrow");
        if (arrow) {
            if (this.openChildrenMenu(arrow)) {
                event.preventDefault();
                event.stopPropagation();
            }
            return;
        }
        const item = target.closest(".protyle-breadcrumb__item");
        if (!item) {
            return;
        }
        if (item.hasAttribute("data-global-type")) {
            return; // 笔记本 / 父文档项交给内核自己的点击处理
        }
        const bar = item.parentElement;
        if (!bar || !bar.classList.contains(BAR_CLASS)) {
            return;
        }
        const blockID = item.getAttribute("data-node-id") || "";
        if (!blockID) {
            return;
        }
        const protyle = this.getEditorProtyle();
        if (!protyle || protyle.lite || this.isMultiSelectMode()) {
            return;
        }
        event.preventDefault();
        try {
            if (blockID === protyle.block.rootID) {
                if (!protyle.block.showAll && protyle.block.id === protyle.block.rootID) {
                    return;
                }
                void openMobileFileById(this.app, blockID, [Constants.CB_GET_FOCUS], "start", protyle.notebookId, undefined, true);
                return;
            }
            // 与内核 zoomOut 一致：点击当前聚焦项只做聚焦/滚动，不重新加载文档
            const activeElement = bar.querySelector(".protyle-breadcrumb__item--active");
            if (activeElement && activeElement.getAttribute("data-node-id") === blockID) {
                const focusElement = protyle.wysiwyg && protyle.wysiwyg.element ?
                    protyle.wysiwyg.element.querySelector(`[data-node-id="${blockID}"]`) : null;
                if (focusElement) {
                    this.focusBlockElement(focusElement);
                    focusElement.scrollIntoView();
                    return;
                }
            }
            void openMobileFileById(this.app, blockID, [Constants.CB_GET_ALL], "start", protyle.notebookId);
        } catch (error) {
            console.warn("[sy-bc] 聚焦块失败", error);
        }
    }

    focusBlockElement(element) {
        if (!element) {
            return;
        }
        const protyle = this.getEditorProtyle();
        const instance = protyle && typeof protyle.getInstance === "function" ? protyle.getInstance() : null;
        if (instance && typeof instance.focusBlock === "function") {
            try {
                instance.focusBlock(element);
                return;
            } catch (error) {
                // 忽略
            }
        }
        const editable = element.getAttribute("contenteditable") === "true" ? element :
            element.querySelector('[contenteditable="true"]');
        if (editable) {
            try {
                editable.focus({preventScroll: true});
            } catch (error) {
                // 忽略
            }
        }
    }

    // 与内核一致：←/→ 在路径项间移动，↓/Enter 展开下级菜单，Esc 回到正文
    handleKeyDown(event) {
        if (this.disposed || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
            return;
        }
        const target = event.target;
        if (!target || !target.closest) {
            return;
        }
        const item = target.closest(".protyle-breadcrumb__item");
        if (!item) {
            return;
        }
        const bar = item.closest("." + BAR_CLASS);
        if (!bar) {
            return;
        }
        if (window.siyuan.menus && window.siyuan.menus.menu && window.siyuan.menus.menu.element &&
            !window.siyuan.menus.menu.element.classList.contains("fn__none")) {
            return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            const sibling = this.getSiblingItem(item, event.key === "ArrowRight");
            if (sibling) {
                this.focusItem(sibling);
            }
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (event.key === "ArrowDown" || event.key === "Enter") {
            const rect = item.getBoundingClientRect();
            const position = {target: item, x: rect.left, y: rect.bottom, h: rect.height, isLeft: false};
            const globalType = item.getAttribute("data-global-type");
            const protyle = this.getEditorProtyle();
            if (globalType === "document" || globalType === "notebook") {
                const notebook = protyle ? protyle.notebookId : "";
                const parentID = globalType === "document" ? (item.getAttribute("data-node-id") || "") : "";
                void this.openDocumentMenu(notebook, parentID, position, this.getCurrentPathIDs(bar));
            } else {
                this.openChildrenMenuForItem(item, position);
            }
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (event.key === "Escape") {
            this.restoreEditorFocus();
            event.preventDefault();
            event.stopPropagation();
        }
    }

    getSiblingItem(item, forward) {
        let sibling = forward ? item.nextElementSibling : item.previousElementSibling;
        while (sibling && !sibling.classList.contains("protyle-breadcrumb__item")) {
            sibling = forward ? sibling.nextElementSibling : sibling.previousElementSibling;
        }
        return sibling;
    }

    focusItem(item) {
        const bar = item.closest("." + BAR_CLASS);
        if (!bar) {
            return;
        }
        bar.querySelectorAll(".protyle-breadcrumb__item").forEach((element) => {
            element.setAttribute("tabindex", element === item ? "0" : "-1");
        });
        item.setAttribute("tabindex", "0");
        try {
            item.focus({preventScroll: true});
        } catch (error) {
            // 忽略
        }
        item.scrollIntoView({block: "nearest", inline: "nearest"});
    }

    restoreEditorFocus() {
        const protyle = this.getEditorProtyle();
        if (protyle && protyle.wysiwyg && protyle.wysiwyg.element) {
            try {
                protyle.wysiwyg.element.focus({preventScroll: true});
            } catch (error) {
                // 忽略
            }
        }
    }

    // 与桌面端一致：打开指定路径项的下级块菜单
    openChildrenMenuForItem(item, position) {
        const protyle = this.getEditorProtyle();
        const breadcrumb = protyle && protyle.breadcrumb;
        if (!protyle || !breadcrumb || typeof breadcrumb.openItemChildren !== "function") {
            return false;
        }
        try {
            breadcrumb.openItemChildren(protyle, item, position);
            return true;
        } catch (error) {
            console.warn("[sy-bc] 打开下级菜单失败", error);
            return false;
        }
    }

    // 与桌面端一致：点箭头调用内核的 openItemChildren，打开该项的下级块/文档菜单
    openChildrenMenu(arrow) {
        const item = arrow.previousElementSibling;
        if (!item || !item.classList.contains("protyle-breadcrumb__item")) {
            return false;
        }
        const protyle = this.getEditorProtyle();
        const breadcrumb = protyle && protyle.breadcrumb;
        if (!protyle || !breadcrumb || typeof breadcrumb.openItemChildren !== "function") {
            return false;
        }
        const rect = arrow.getBoundingClientRect();
        try {
            breadcrumb.openItemChildren(protyle, item, {
                target: arrow, x: rect.left, y: rect.bottom, h: rect.height, isLeft: false,
            });
            return true;
        } catch (error) {
            console.warn("[sy-bc] 打开下级菜单失败", error);
            return false;
        }
    }

    // ------------------------------------------------------------ 杂项

    escapeHTML(text) {
        return String(text === undefined || text === null ? "" : text)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    escapeAttr(text) {
        return this.escapeHTML(text).replace(/"/g, "&quot;");
    }

    // 与内核 getDocDisplayName 使用的 escapeHtmlTextAndAttr 一致
    escapeLabelText(text) {
        return this.escapeHTML(text).replace(/"/g, "&quot;");
    }

    decodeHTML(text) {
        return String(text === undefined || text === null ? "" : text)
            .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
            .replace(/&amp;/g, "&");
    }

    // 与内核 app/src/util/escape.ts 的 escapeHtml 一致（仅转义 & 和 <）
    escapeGlobalHtml(text) {
        return String(text === undefined || text === null ? "" : text)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;");
    }

    // 与内核 app/src/protyle/breadcrumb/icon.ts + emoji/iconValue.ts 对齐
    getIconValueKind(value) {
        if (value.startsWith("api/icon/getDynamicIcon")) {
            return "dynamic";
        }
        if (this.normalizeNetworkIconURL(value)) {
            return "network";
        }
        if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value) || value.startsWith("//")) {
            return "invalid";
        }
        if (value.includes(".")) {
            return "custom";
        }
        return "unicode";
    }

    normalizeNetworkIconURL(value) {
        try {
            const url = new URL(value.trim());
            if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) {
                return "";
            }
            return url.href;
        } catch (error) {
            return "";
        }
    }

    getCustomIcon(icon, className = "protyle-breadcrumb__graphic") {
        if (!icon || typeof icon !== "string") {
            return "";
        }
        const kind = this.getIconValueKind(icon);
        if (kind === "invalid") {
            return "";
        }
        if (kind === "unicode" && (!/^[\da-f]+(?:-[\da-f]+)*$/i.test(icon) || icon.split("-").some((value) => {
            const codePoint = parseInt(value, 16);
            return codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff);
        }))) {
            return "";
        }
        if (kind !== "unicode") {
            let src;
            let network = false;
            if (kind === "dynamic") {
                src = icon.replace(/&amp;/g, "&");
            } else if (kind === "network") {
                src = this.normalizeNetworkIconURL(icon.replace(/&amp;/g, "&"));
                network = true;
            } else {
                src = "/emojis/" + icon;
            }
            if (!src) {
                return "";
            }
            return `<img class="${className}" src="${this.escapeAttr(src)}"${network ? " referrerpolicy=\"no-referrer\"" : ""}/>`;
        }
        try {
            const emoji = icon.split("-")
                .map((value) => String.fromCodePoint(parseInt(value, 16))).join("");
            return emoji ? `<span class="${className}">${this.escapeHTML(emoji)}</span>` : "";
        } catch (error) {
            return "";
        }
    }

    // 与内核 app/src/editor/getIcon.ts 的 getIconByType 保持一致
    getIconByType(type, sub) {
        switch (type) {
            case "NodeDocument": return "iconFile";
            case "NodeThematicBreak": return "iconLine";
            case "NodeParagraph": return "iconParagraph";
            case "NodeHeading": return sub ? "icon" + sub.toUpperCase() : "iconHeadings";
            case "NodeBlockquote": return "iconQuote";
            case "NodeTabs": return "iconTabs";
            case "NodeTabItem": return "iconTabItem";
            case "NodeCallout": return "iconCallout";
            case "NodeList": return sub === "t" ? "iconCheck" : (sub === "o" ? "iconOrderedList" : "iconList");
            case "NodeListItem":
            case "NodeMindmapItem": return "iconListItem";
            case "NodeMindmap": return "iconMindmap";
            case "NodeCodeBlock":
            case "NodeYamlFrontMatter": return "iconCode";
            case "NodeTable": return "iconTable";
            case "NodeBlockQueryEmbed": return "iconSQL";
            case "NodeSuperBlock": return "iconSuper";
            case "NodeMathBlock": return "iconMath";
            case "NodeHTMLBlock": return "iconHTML5";
            case "NodeWidget": return "iconBoth";
            case "NodeCustomBlock": return "iconPlugin";
            case "NodeIFrame": return "iconGlobe";
            case "NodeVideo": return "iconVideo";
            case "NodeAudio": return "iconRecord";
            case "NodeAttributeView": return "iconDatabase";
            default: return "";
        }
    }
};
