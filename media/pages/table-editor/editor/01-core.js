/* =============================================================================
 * 01-core.js  —— 核心运行时（必须最先加载）
 * -----------------------------------------------------------------------------
 * 本文件提供整个表格编辑器的「公共底座」，其它脚本都依赖这里定义的全局对象与函数：
 *   1. 运行时配置 __CFG（由 BaseEditorProvider 注入 dataType / msgType）
 *   2. 全局状态对象 S：数据、选区、编辑态、剪贴板、撤销栈、列宽行高、
 *      搜索/筛选关键字、列选择等所有跨模块共享的状态都挂在 S 上
 *   3. 日志工具 dbg（仅打印到 webview 控制台，不再 postMessage 转发）
 *   4. 撤销 / 重做：snapshot / restoreSnapshot / pushHistory / undo / redo
 *   5. 入口 init()：建立 vscode 通道、绑定工具栏与全局事件
 *   6. 扩展端消息分发（init 数据下发 / saved / pushDone / pushResult / pushError）
 *   7. 通用工具函数：escapeHtml / formatCellValue / genUuidV4 / showToast
 *
 * 注意：函数声明仅在所在 <script> 内部提升，跨文件不会提升；因此本文件必须最先加载。
 * ========================================================================== */

// 表格编辑器主逻辑
// 运行时配置由 BaseEditorProvider 注入（dataType / msgType）
var __CFG = (typeof window !== 'undefined' && window.__EDITOR_CONFIG__) || { dataType: '', msgType: '' };

// ==================== 日志 ====================
// 仅打到 webview 自身控制台（开发者工具中查看）；不再通过 postMessage 转发给扩展端，
// 避免日志在两侧双倍打印导致截断。
// 默认关闭：避免高频路径（mousemove/选区刷新/虚拟滚动）刷屏并影响性能。
// 调试时在控制台执行 `S._debug = true`（或在 URL 末尾加 `?xsdebug=1`）即可打开。
var __LOG_TAG = '[TC-WEBVIEW][' + (__CFG.dataType || '?') + '#' + Math.random().toString(36).slice(2, 6) + ']';
var __DBG_DEFAULT = false;
try {
    if (typeof window !== 'undefined') {
        if (window.__XS_DEBUG__ === true) __DBG_DEFAULT = true;
        if (window.location && /[?&]xsdebug=1\b/.test(window.location.search || '')) __DBG_DEFAULT = true;
    }
} catch (_) {}
function dbg() {
    // 注：S 在本文件后面才声明（var 提升，但赋值在后），首屏极早期可能 undefined；
    // 此处用全局默认值兜底。
    var on = (typeof S !== 'undefined' && S && typeof S._debug === 'boolean') ? S._debug : __DBG_DEFAULT;
    if (!on) return;
    var args = Array.prototype.slice.call(arguments);
    try {
        var d = new Date();
        var hh = String(d.getHours()).padStart(2, '0');
        var mm = String(d.getMinutes()).padStart(2, '0');
        var ss = String(d.getSeconds()).padStart(2, '0');
        var ms = String(d.getMilliseconds()).padStart(3, '0');
        var ts = '[' + hh + ':' + mm + ':' + ss + '.' + ms + ']';
        console.log.apply(console, [ts + __LOG_TAG].concat(args));
    } catch (_) {}
}

// 判断当前打开的文件是否为 YAML。保留供 YAML 专属能力使用（如 YAML 校验、格式化等）。
// 注意：展开步骤功能不应再依赖此函数 —— 请改用 supportsStepsExpansion()，因为
// JSON 文件同样具备嵌套 steps 结构（json-parser 与 yaml-parser 输出的 rawRowGroups 完全等价）。
function isYamlFile() {
    return (S.dataType || '') === 'yaml';
}

// 判断当前文件类型是否"支持步骤展开"。凡是被解析器构造成 detailTable + rawRowGroups
// 嵌套结构的类型都支持（当前为 yaml / json）；纯扁平文本（如 csv）不支持。
// 该门面是「展开步骤」相关 gating 的唯一决策入口，未来若新增支持类型只需在此扩展一处。
function supportsStepsExpansion() {
    var t = S.dataType || '';
    return t === 'yaml' || t === 'json';
}

// 判断当前数据是否含 steps 字段（表头包含 'steps' 列）。展开步骤功能除要求
// 结构化文件类型（yaml/json）外，还必须满足文件本身带有 steps 字段，
// 避免无 steps 列的文件误显示「展开步骤」入口。
function hasStepsColumn() {
    var h = (S.data && S.data.headers) || [];
    return h.indexOf('steps') >= 0;
}

var S = {
    dataType: __CFG.dataType,
    msgType: __CFG.msgType,
    // 是否为案例文件（含 testcase_id）：由扩展端通过配置与 Data 帧下发；
    // 非案例文件时隐藏/禁用案例专属功能（推送、格式校验、展开步骤、删除等）。
    isCaseFile: !!__CFG.isCaseFile,
    data: { headers: [], rows: [] },
    // 当前文档的绝对路径（由扩展端通过 Data 消息下发），用于 UI 状态命名空间隔离，
    // 避免同 dataType 的不同文件之间共享列宽/行高/筛选/搜索/滚动位置。
    filePath: '',
    sel: new Set(),         // 选中的行号集合
    cell: null,             // 当前激活单元格 {r, c}
    clip: null,             // 单元格剪贴板
    mods: new Set(),        // 修改过的单元格 key="r,c"
    // 修改时间戳映射：key="r,c" -> timestamp(ms)，由 render 层懒补，用于参与
    // "推送失败 vs 用户修改" 的时间竞争，保证失败后再修改能叠加显示 modified 黄底
    _modsTime: {},
    colWidths: {},          // 列宽
    rowHeights: {},         // 行高（key=行索引，value=高度像素），仅在内存中保留
    // "已完全展开"行的索引集合：由双击/拖动触发的 _expandRowToFitContent 写入。
    // 渲染层（_buildRowHtml / patchCell）会跳过 --xs-clamp 行数限制，让 CSS 默认值（99）
    // 接管，避免"行高已是多行，但 cell-wrap 还在按 floor(rowH/lineH) 截断"的不一致。
    _rowExpanded: new Set(),
    // steps 展开模式下 5 个子列的宽度（像素）：[序号, 步骤描述, 预期结果, 数据, 操作]
    // null 表示使用默认宽度；拖动后写入数组。总宽需保持与 S.colWidths[stepsCol] 同步。
    _stepsSubW: null,
    // steps 展开模式下子列独立筛选（折叠不匹配的子步骤，整行仍显示）：
    //   { subIdx: Set<string> }，subIdx ∈ {1:描述, 2:预期, 3:数据}；
    //   序号(0)/操作(4) 不参与筛选。空对象 = 无筛选。
    //   语义：对当前所有 view 行的 steps 单元格，解析出的每个子步骤，如果对应字段的值
    //   不在白名单里则从该行的子表格中剔除（不影响主表行数）；若某行剔除后全空，显示占位提示。
    _stepsSubFilters: {},
    vscode: null,
    editing: false,
    _ctxRow: -1,            // 右键当前行
    _ctxCol: -1,            // 右键当前列
    _docBound: false,
    // 明细弹窗状态
    _detailField: '',       // 当前打开明细的字段名
    _detailRowIdx: -1,      // 当前打开明细的主表行号
    _detailMods: new Set(), // 明细修改集合 key="di,ci"
    // F13 · 附件管理弹窗状态 {ri, ci, items, failures, requestId, uploading, timer}
    _attachmentModal: null,
    _detailEditing: false,
    _detailSel: new Set(),  // 明细选中的子行
    // 查找/替换
    _matches: [],           // [{r, c}]
    _matchIdx: -1,          // 当前命中的 match 索引
    _findKw: '',            // 当前关键字
    // 顶部搜索过滤
    _searchKw: '',          // 搜索关键字
    // 列筛选（Excel 风格）：key=列索引，value=Set<string>（保留显示的值集合；为空集表示全部隐藏）
    _colFilters: {},
    // 当前打开的筛选弹窗内部状态
    _filterUI: null,        // {col, kw, selected:Set<string>}
    // 撤销/重做
    _history: [],           // 过去的快照栈
    _future: [],            // 已撤销可重做的栈
    _HISTORY_LIMIT: 100,
    // 撤销/重做触发的 saveFile 节流定时器：合并 Cmd+Z/Cmd+Y 连击产生的多次 save，
    // 避免扩展端处理顺序与 webview 处理顺序错位时旧 Data 帧覆盖新 S.data。
    _restoreSaveTimer: 0,
    // 列选择（Excel 风格）
    colSel: new Set(),      // 选中的列索引集合
    _colSelAnchor: -1,      // shift 多选锚点列
    // 单元格矩形选区（Excel 风格）：{anchor:{r,c}, focus:{r,c}}；为 null 表示无矩形选区
    cellSel: null,
    _cellDragging: false,   // 是否处于鼠标拖选中
    // 行选锚点（Shift 区间扩展用）
    _rowSelAnchor: -1,
    // 虚拟滚动（仅当 view 行数 ≥ XS_VIRTUAL_THRESHOLD 时启用）
    _virtualOn: false,      // 当前是否启用虚拟滚动
    _viewRows: [],          // 当前可见的原始行号列表（应用搜索/列筛选后）
    _rowOffsets: [0],       // 累积偏移表，长度 = _viewRows.length + 1
    _vRange: null,          // 当前已渲染的视口区间 [from, to)
    _vScrollRaf: 0,         // requestAnimationFrame id（节流标记）
    // 调试日志开关（默认关闭，避免控制台被高频日志淹没）
    _debug: __DBG_DEFAULT,
    // 推送中标志：避免连点 push 按钮重复发送
    _pushing: false,
    // "仅看已修改行"筛选开关（基于快照差异高亮信息）
    _modifiedOnly: false,
    // "仅看新增行"筛选开关
    _addedOnly: false,
    // "仅看已标记行"筛选开关
    _markedOnly: false,
    // 明细弹窗中修改过的单元格标记（持久化，不受 S.mods.clear() 影响）
    _detailModCellKeys: new Set(),
    // toast 当前隐藏定时器（避免连续 toast 互相截断）
    _toastTimer: null,
    // 表头中文别名映射（仅用于表头展示，不写回原始文件）
    // key = headers 中的英文字段名，value = 中文显示名
    headerLabels: {},
    // 用户手动标记高亮：rects 列表 + 渲染用的快速查找 Map/Set
    _userMarks: { rects: [], cellMap: null, rowMap: null, rowSet: null, cellTime: null, rowTime: null },
    // undo/redo 刚发出 setMarkRects 与 saveFile 后的«标记保护期»终点时间戳（ms）。
    // 保护期内 webview 拒绝来自扩展端的 userMarks 字段覆盖，避免«并发处理中的 save 消息读到
    // setMarks 写盘前的旧值»这种竞态将最新的标记状态冲掉。保护期足以覆盖一次事件循环加 fs flush。
    _markGuardUntil: 0,
    // 高亮操作时间戳（用于按时间顺序决定叠加优先级）
    _highlightedTime: 0,  // _highlightedCells 最近一次设置的时间
    _addedRowTime: 0,     // _addedRowSet 最近一次更新的时间
    // 推送失败 tsId -> 失败时间戳（ms）；用于和用户标记/推送高亮按时间戳竞争优先级
    _pushFailedTime: new Map(),
    // B3：推送失败 tsId -> severity（'error' | 'warn'）；error → 红行号色条，warn → 黄行号色条。
    //   行级 severity 由字段级 fieldSeverities 中的最严重值决定，缺省视为 'error'。
    _pushFailedSeverity: new Map(),
    // B3 · 单元格级：推送失败 tsId -> field 字符串数组（同一行可能多字段失败）
    _pushFailedFields: new Map(),
    // B3 · 单元格级：推送失败 tsId -> 与 _pushFailedFields 数组一一对应的 severity 数组
    //   ('error'|'warn')[]，用于按具体字段独立取色（error 列红 / warn 列黄）。
    _pushFailedFieldSeverity: new Map(),
    // B4 · 字段级细粒度定位：推送失败 tsId -> 与 _pushFailedFields 一一对应的
    //   Array<{stepIdx?, subField?}>。用于展开态子表格 sub-td / 明细弹窗 dv2 输入框精确高亮。
    //   元素为 {} 或未定义 → 无细粒度定位，前端回退到整列高亮。
    _pushFailedFieldCells: new Map(),
    // B5 · 字段级独立 reason：推送失败 tsId -> 与 _pushFailedFields 一一对应的 string[]。
    //   用于 hover 单元格时只显示该单元格自己的问题（而非行级合并 reason）。
    _pushFailedFieldReasons: new Map(),
    // 步骤展开/折叠模式切换（默认非展开 → 点击明细链接弹窗编辑）
    _stepsExpanded: false
};

// 统一判断「是否有任何弹窗/输入控件正在打开」，供全局快捷键拦截使用。
// 新增弹窗时只需在这里追加判断，避免散落在多个 keydown 处。
function _isAnyModalOpen() {
    try {
        if (typeof isXsPromptOpen === 'function' && isXsPromptOpen()) return true;
        if (typeof isDetailModalOpen === 'function' && isDetailModalOpen()) return true;
        if (typeof isArrayCellEditorOpen === 'function' && isArrayCellEditorOpen()) return true;
        var attachmentModal = document.getElementById('attachmentModal');
        if (attachmentModal && attachmentModal.classList.contains('show')) return true;
    } catch (_) {}
    return false;
}

// 统一判断「焦点是否在原生输入控件 / 可编辑节点内」。
function _isFocusInForm() {
    var ae = document.activeElement;
    return !!(ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable));
}

// ==================== 用户标记高亮 ====================
// 重建 _userMarks 的快速查找 Set（含颜色信息和时间戳）
// rects 按应用顺序排列，后标记的覆盖先标记的
function _rebuildUserMarksCache() {
    var rects = (S._userMarks && S._userMarks.rects) || [];
    var cellMap = {};  // key:"ri:ci" -> {bgColor, fontColor, timestamp}
    var rowMap = {};   // key:rowIdx -> {bgColor, fontColor, timestamp}
    var rowSet = new Set();
    var cellTime = {}; // key:"ri:ci" -> timestamp (用于外部时间比较)
    var rowTime = {};  // key:rowIdx -> timestamp
    rects.forEach(function (rc) {
        var bg = rc.bgColor || null;
        var fg = rc.fontColor || null;
        var ts = (rc.timestamp != null) ? rc.timestamp : 0;  // 无时间戳视为时间 0（最旧）
        if (rc.c1 === -1) {
            // 整行标记：覆盖该行内之前所有单元格级标记
            for (var r = rc.r1; r <= rc.r2; r++) {
                rowSet.add(r);
                rowMap[r] = { bgColor: bg, fontColor: fg, timestamp: ts };
                rowTime[r] = ts;
                var rPrefix = r + ':';
                for (var key in cellMap) {
                    if (cellMap.hasOwnProperty(key) && key.indexOf(rPrefix) === 0) {
                        delete cellMap[key];
                        delete cellTime[key];
                    }
                }
            }
        } else {
            for (var r = rc.r1; r <= rc.r2; r++) {
                for (var c = rc.c1; c <= rc.c2; c++) {
                    var ck = r + ':' + c;
                    cellMap[ck] = { bgColor: bg, fontColor: fg, timestamp: ts };
                    cellTime[ck] = ts;
                }
            }
        }
    });
    S._userMarks.cellMap = cellMap;
    S._userMarks.rowMap = rowMap;
    S._userMarks.rowSet = rowSet;
    S._userMarks.cellTime = cellTime;
    S._userMarks.rowTime = rowTime;
}
// 判断 (ri, ci) 是否被用户标记，返回 {bgColor, fontColor, timestamp} 或 null
// 优先级由 _rebuildUserMarksCache 保证：rects 顺序遍历，后标记自动覆盖先标记
function isUserMarked(ri, ci) {
    var um = S._userMarks;
    if (!um || !um.rects || um.rects.length === 0) return null;
    if (!um.cellMap) _rebuildUserMarksCache();
    // cellMap 已包含"最后生效的单元格级标记"（被行标记覆盖的项已清除）
    var cellInfo = um.cellMap && um.cellMap[ri + ':' + ci];
    if (cellInfo) return cellInfo;
    // 整行标记（未被后续单元格级标记覆盖的行）
    if (um.rowSet && um.rowSet.has(ri)) return um.rowMap[ri] || { bgColor: null, fontColor: null, timestamp: 0 };
    return null;
}
// 判断某行是否有任何单元格被标记（行标记 或 单元格标记都算）
function _isRowMarked(ri) {
    var um = S._userMarks;
    if (!um || !um.rects || um.rects.length === 0) return false;
    if (!um.cellMap) _rebuildUserMarksCache();
    // 整行标记
    if (um.rowSet && um.rowSet.has(ri)) return true;
    // 单元格级标记：遍历 cellMap 查找该行
    var prefix = ri + ':';
    for (var key in um.cellMap) {
        if (um.cellMap.hasOwnProperty(key) && key.indexOf(prefix) === 0) return true;
    }
    return false;
}
// 统计有标记的行的数量
function _countMarkedRows() {
    var um = S._userMarks;
    if (!um || !um.rects || um.rects.length === 0) return 0;
    if (!um.cellMap) _rebuildUserMarksCache();
    var markedSet = new Set();
    // 整行标记的所有行
    if (um.rowSet) um.rowSet.forEach(function (r) { markedSet.add(r); });
    // 单元格标记的所属行
    for (var key in um.cellMap) {
        if (um.cellMap.hasOwnProperty(key)) {
            var colonIdx = key.indexOf(':');
            if (colonIdx > 0) markedSet.add(parseInt(key.substring(0, colonIdx), 10));
        }
    }
    return markedSet.size;
}

// ==================== 撤销/重做 ====================
// 浅克隆数据：每行用 slice 复制；嵌套数组单元格做一次浅 slice。
// 避免 JSON.stringify+parse 在大表上的性能开销与额外内存。
function _cloneRows(rows) {
    if (!Array.isArray(rows)) return [];
    var out = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
        var src = rows[i];
        if (!Array.isArray(src)) { out[i] = src; continue; }
        var dst = new Array(src.length);
        for (var j = 0; j < src.length; j++) {
            var v = src[j];
            // 数组列单元格：浅 slice 一份，避免后续编辑直接 mutate 历史快照
            dst[j] = Array.isArray(v) ? v.slice() : v;
        }
        out[i] = dst;
    }
    return out;
}

// 深克隆明细表数据，用于快照保存，避免 undo/redo 后 detailTables 长度与 rows 不一致
function _cloneDetailTables(dts) {
    if (!Array.isArray(dts)) return undefined;
    return dts.map(function (dt) {
        if (!dt) return dt;
        var c = { field: dt.field, fieldDisplay: dt.fieldDisplay };
        if (Array.isArray(dt.headers)) c.headers = dt.headers.slice();
        // rawRowTypes：字符串数组，浅 slice 足够
        if (Array.isArray(dt.rawRowTypes)) c.rawRowTypes = dt.rawRowTypes.slice();
        // rawRowGroups：含嵌套对象/数组，JSON 往返深克隆
        if (Array.isArray(dt.rawRowGroups)) {
            try { c.rawRowGroups = JSON.parse(JSON.stringify(dt.rawRowGroups)); }
            catch (e) { c.rawRowGroups = []; }  // 序列化失败时降级为空
        }
        // rowGroups：二维字符串数组，逐层克隆
        if (Array.isArray(dt.rowGroups)) {
            c.rowGroups = dt.rowGroups.map(function (rg) {
                if (!Array.isArray(rg)) return rg;
                return rg.map(function (r) {
                    if (!Array.isArray(r)) return r;
                    return r.slice();
                });
            });
        }
        return c;
    });
}

// 浅克隆推送失败映射：tsIds Set + reasons Map + time Map
// 【P7】实现下沉到 HighlightModel.snapshotForUndo，本处保留仅是历史注释锚点，
// 若需扩展快照采集，直接改门面即可，避免多处内联复制导致格式契约漂移。

function snapshot() {
    try {
        var d = S.data || {};
        // 高亮相关字段统一交给门面采集（P7 抽取自 snapshot() 内联逻辑）
        var _hlSnap = HighlightModel.snapshotForUndo(S);
        var snap = {
            headers: Array.isArray(d.headers) ? d.headers.slice() : [],
            rows: _cloneRows(d.rows),
            mods: Array.from(S.mods),
            addedRowSet: S._addedRowSet ? Array.from(S._addedRowSet) : [],
            // _highlightedTime / _addedRowTime：用于按时间戳决定推送高亮/新增高亮
            // 与用户标记之间的叠加优先级；不入快照会让 undo/redo 后优先级判断错乱。
            highlightedTime: S._highlightedTime || 0,
            addedRowTime: S._addedRowTime || 0,
            // 用户标记（rects）也参与撤销栈，保证标记/取消标记后 Ctrl+Z 可还原
            userMarks: _hlSnap.userMarks,
            // 推送失败标记入快照，避免 undo/redo 误清「与本次操作无关」的失败状态
            pushFailures: _hlSnap.pushFailures
        };
        // 兼容字段：columnTypes 等若存在则一并保留（浅引用够用，前端不修改）
        if (d.columnTypes) snap.columnTypes = d.columnTypes;
        // 深克隆明细表数据，确保 undo/redo 后 detailTables 与 rows 长度一致
        if (d.detailTables) snap.detailTables = _cloneDetailTables(d.detailTables);
        if (d.detailTable) snap.detailTable = _cloneDetailTables([d.detailTable])[0];
        return snap;
    } catch (err) {
        return null;
    }
}

// 浅克隆标记 rects 数组：P7 起实现下沉到 HighlightModel（snapshotForUndo /
// restoreFromSnapshot 内部使用），字段兜底（bgColor/fontColor→null，timestamp→0）
// 与旧版严格等价。

// ---- restoreSnapshot 内部辅助：拆分以降低单个函数复杂度 ----

// 还原数据主体（headers/rows/columnTypes/detailTables）
function _restoreData(snap) {
    var d = snap.data ? snap.data : { headers: snap.headers, rows: snap.rows, columnTypes: snap.columnTypes };
    S.data = d || { headers: [], rows: [] };
    if (!S.data.headers) S.data.headers = [];
    if (!S.data.rows) S.data.rows = [];
    if (snap.detailTables) S.data.detailTables = snap.detailTables;
    else if (snap.data && snap.data.detailTables) S.data.detailTables = snap.data.detailTables;
    if (snap.detailTable) S.data.detailTable = snap.detailTable;
    else if (snap.data && snap.data.detailTable) S.data.detailTable = snap.data.detailTable;
    S.mods = new Set(snap.mods || []);
}

// ── 展开步骤「视图对齐」公用函数 ──
// 在数据主体（S.data.rows）被任何来源覆盖（外部数据帧 / undo / redo）后调用。
// 根据当前 S._stepsExpanded 状态，把主表 steps 列刷回一致的呈现形态：
//   - 展开态：写入 _buildStepCombined(raws) 的展开文本
//   - 折叠态：写入 '[N 项]' 折叠文本
// 若 steps 列缺失（切到其他类型文件），静默降级为折叠态并同步按钮文案，
// 避免视图/按钮/数据三者不一致。setState 不在这里触发，交由上层调用点决定。
function _alignStepsExpansion() {
    try {
        var headers = (S.data && S.data.headers) || [];
        var stepsCol = headers.indexOf('steps');
        // steps 列不存在：静默降级折叠态（切到非 case 文件时的兜底）
        if (stepsCol < 0) {
            if (S._stepsExpanded) {
                S._stepsExpanded = false;
                var btnMiss = document.getElementById('expandStepsBtn');
                if (btnMiss) btnMiss.textContent = '展开步骤';
            }
            return;
        }
        var dt = (typeof getDetailTableByCol === 'function') ? getDetailTableByCol(stepsCol) : null;
        if (!dt || !dt.rawRowGroups) return;
        var rows = (S.data && S.data.rows) || [];
        if (S._stepsExpanded && typeof _buildStepCombined === 'function') {
            for (var ri = 0; ri < rows.length; ri++) {
                var raws = dt.rawRowGroups[ri];
                if (!Array.isArray(raws) || raws.length === 0) continue;
                // 样例数据行：允许跟随整表展开态同步 steps 列展示（仅 UI 呈现，
                // 手动编辑仍受 isFrozenCell 冻结保护，不视为用户编辑）
                var combined = _buildStepCombined(raws);
                if (combined) rows[ri][stepsCol] = combined;
            }
        } else {
            // 折叠态：恢复 '[N 项]' 展示，覆盖可能残留在 snapshot 中的展开文本
            for (var ri2 = 0; ri2 < rows.length; ri2++) {
                var raws2 = dt.rawRowGroups[ri2];
                if (!Array.isArray(raws2) || raws2.length === 0) continue;
                // 样例数据行：允许跟随整表折叠态同步 steps 列展示
                rows[ri2][stepsCol] = '[' + raws2.length + ' 项]';
            }
        }
    } catch (_e) { /* 静默降级，视图仍能渲染 */ }
}

// 清理选区相关状态（行/列/单元格矩形选区/锚点）
function _restoreClearSel() {
    S.sel.clear();
    // 行列增删可能让旧矩形/列选索引失效，统一清除
    S.cellSel = null;
    if (S.colSel) S.colSel.clear();
    S._colSelAnchor = -1;
    S._rowSelAnchor = -1;
}

// 还原推送失败标记 —— P7 起主体逻辑由 HighlightModel.restoreFromSnapshot 承担；
// 本函数保留是为了保持撤销栈调用点的语义顺序稳定。
function _restorePushFailures(snap) {
    HighlightModel.restoreFromSnapshot(S, snap);
}

// 还原新增行集合 / 时间戳
function _restoreAddedAndTimes(snap) {
    S._addedRowSet = new Set(snap.addedRowSet || []);
    S._highlightedTime = snap.highlightedTime || 0;
    S._addedRowTime = snap.addedRowTime || 0;
}

// 还原用户标记 rects，并通知扩展端持久化
// P7：rects 恢复主体已在 _restorePushFailures 中随 restoreFromSnapshot 一并完成，
// 本函数只保留 01-core 决策的两个副作用：
//   1) 「标记保护期」1500ms，拒绝扩展端 save/pushSuccess 帧的旧值覆盖
//   2) postMessage('setMarkRects', ...) 通知扩展端持久化到 markStore.json
function _restoreUserMarks(snap) {
    // 拿到当前已被 restoreFromSnapshot 恢复的 rects 快照（源已在 S._userMarks.rects）
    var _restoredMarks = (S._userMarks && Array.isArray(S._userMarks.rects))
        ? S._userMarks.rects
        : [];
    // «标记保护期»：1500ms内拒绝扩展端«与本地不一致»的 userMarks 覆盖（主要防«save 并发读到旧值»）
    S._markGuardUntil = Date.now() + 1500;
    dbg('🔒 markGuard armed for 1500ms, restored rects=' + _restoredMarks.length);
    try {
        if (S.vscode) {
            // setMarkRects 在扩展端：rects.length===0 走 clearMarks，否则走 setMarks，覆盖式持久化。
            S.vscode.postMessage({ type: 'setMarkRects', rects: _restoredMarks });
        }
    } catch (_) { /* ignore */ }
}

// 节流版 saveFile：100ms 内的多次 restoreSnapshot 只产生一次 save，
// 避免连击 Cmd+Z/Cmd+Y 时多个 save 在管道里与 Data 帧时序错位、
// 引发自反弹帧覆盖最新 S.data 的竞态。
function _scheduleRestoreSave() {
    if (S._restoreSaveTimer) {
        try { clearTimeout(S._restoreSaveTimer); } catch (_) {}
    }
    S._restoreSaveTimer = setTimeout(function () {
        S._restoreSaveTimer = 0;
        try { saveFile(); } catch (_) {}
    }, 100);
}

function restoreSnapshot(snap) {
    if (!snap) return;
    _restoreData(snap);
    _restoreClearSel();
    _restorePushFailures(snap);
    _restoreAddedAndTimes(snap);
    _restoreUserMarks(snap);
    // undo/redo 会把 snapshot 里保存的 rows 覆盖回 S.data.rows。
    // 若 snapshot 拍摄时的展开态与当前 _stepsExpanded 不一致（例如展开态拍照后收起，再 undo），
    // rows 里 steps 列会残留展开文本，与折叠按钮状态冲突。
    // 交由 _alignStepsExpansion 统一按当前状态刷回一致形态。
    _alignStepsExpansion();
    renderTable();
    _scheduleRestoreSave();
}

// 在每次将要发生数据修改之前调用，记录当前快照到 history
function pushHistory() {
    var snap = snapshot();
    if (!snap) return;
    S._history.push(snap);
    if (S._history.length > S._HISTORY_LIMIT) S._history.shift();
    // 任何新的修改都会清空 future（标准 undo/redo 语义）
    S._future.length = 0;
}

function clearHistory() {
    S._history.length = 0;
    S._future.length = 0;
}

function undo() {
    if (S.editing || S._detailEditing) { dbg('⏭ undo blocked: editing=' + !!S.editing + ' detailEditing=' + !!S._detailEditing); return; }
    if (_isAnyModalOpen()) { dbg('⏭ undo blocked: modal open'); return; }
    // 兜底：焦点在原生 input/textarea/contenteditable 中时，由浏览器接管 undo，
    // 避免与 webview 的 undo 双触发（02b-bind.js 已先做 e.target 判断，这里再保一道）。
    if (_isFocusInForm()) { dbg('⏭ undo blocked: focus in form'); return; }
    if (S._history.length === 0) { dbg('⏭ undo: history empty'); showToast('没有可撤销的操作', 'error'); return; }
    var current = snapshot();
    var prev = S._history.pop();
    if (current) {
        S._future.push(current);
        // 镜像 history 的容量限制，避免极端连击导致 future 无限增长占用内存
        if (S._future.length > S._HISTORY_LIMIT) S._future.shift();
    }
    dbg('↩ undo done history=' + S._history.length + ' future=' + S._future.length);
    restoreSnapshot(prev);
    showToast('已撤销', 'success');
}

function redo() {
    if (S.editing || S._detailEditing) { dbg('⏭ redo blocked: editing=' + !!S.editing + ' detailEditing=' + !!S._detailEditing); return; }
    if (_isAnyModalOpen()) { dbg('⏭ redo blocked: modal open'); return; }
    if (_isFocusInForm()) { dbg('⏭ redo blocked: focus in form'); return; }
    if (S._future.length === 0) { dbg('⏭ redo: future empty (history=' + S._history.length + ')'); showToast('没有可重做的操作', 'error'); return; }
    var current = snapshot();
    var next = S._future.pop();
    if (current) {
        S._history.push(current);
        if (S._history.length > S._HISTORY_LIMIT) S._history.shift();
    }
    dbg('↪ redo done history=' + S._history.length + ' future=' + S._future.length);
    restoreSnapshot(next);
    showToast('已重做', 'success');
}

// ==================== 初始化 ====================
function init() {
    dbg('▶ init', __CFG.dataType);
    S.vscode = acquireVsCodeApi();
    // 从持久化 state 恢复 UI 状态（列宽/行高/筛选/搜索词/滚动位置）
    loadUiState();
    S.vscode.postMessage({ type: 'init' });
    bindToolbar();
    bindDocument();
    bindContainerScroll();
    // 非案例文件（不含 testcase_id）立即隐藏案例专属功能按钮，避免首屏闪烁
    if (typeof applyNonCaseRestrictions === 'function') applyNonCaseRestrictions();
}

// ==================== UI 状态持久化 ====================
// 使用 vscode.getState/setState 保存列宽/行高/筛选/搜索词/滚动位置，
// 关闭 webview 后重新打开能复原。
// 按 dataType + filePath 进行命名空间隔离：
//   - dataType 区分文件类型（testcase / json 等）
//   - filePath 区分具体文件，避免同一类型不同文件间列宽/行高/筛选/滚动位置串扰
// 首屏 init 时 S.filePath 还没设置（扩展端 Data 消息尚未到达），此时用 '__pending__'
// 作占位，等收到第一帧 Data 消息后会重新 loadUiState 用真实文件路径还原一次。
function _stateKey() {
    return 'ui:' + (S.dataType || 'default') + ':' + (S.filePath || '__pending__');
}
function loadUiState() {
    try {
        var raw = S.vscode && S.vscode.getState ? S.vscode.getState() : null;
        if (!raw) return;
        var snap = raw[_stateKey()];
        if (!snap) return;
        if (snap.colWidths && typeof snap.colWidths === 'object') {
            S.colWidths = {};
            for (var k in snap.colWidths) {
                if (snap.colWidths.hasOwnProperty(k)) S.colWidths[k] = snap.colWidths[k];
            }
        }
        if (snap.rowHeights && typeof snap.rowHeights === 'object') {
            S.rowHeights = {};
            for (var k2 in snap.rowHeights) {
                if (snap.rowHeights.hasOwnProperty(k2)) S.rowHeights[k2] = snap.rowHeights[k2];
            }
        }
        // 恢复"已完全展开"行集合：与 rowHeights 成对出现，否则重开文件后会出现
        // "行高已展开但内容被 --xs-clamp 截断"的不一致。
        // 兼容老快照：若不含 _rowExpanded 但含 rowHeights，则把所有有自定义高度的行
        // 均视为完全展开（这与之前版本中双击/拖动造成的现实含义一致）。
        if (Array.isArray(snap.rowExpanded)) {
            S._rowExpanded = new Set(snap.rowExpanded.map(function (x) { return parseInt(x, 10); }).filter(function (x) { return !isNaN(x); }));
        } else {
            S._rowExpanded = new Set();
            if (S.rowHeights) {
                for (var _krk in S.rowHeights) {
                    if (!S.rowHeights.hasOwnProperty(_krk)) continue;
                    var _ri = parseInt(_krk, 10);
                    if (!isNaN(_ri) && S.rowHeights[_krk] > 0) S._rowExpanded.add(_ri);
                }
            }
        }
        if (snap.colFilters && typeof snap.colFilters === 'object') {
            S._colFilters = {};
            for (var fc in snap.colFilters) {
                if (snap.colFilters.hasOwnProperty(fc)) {
                    var arr = snap.colFilters[fc] || [];
                    if (Array.isArray(arr)) S._colFilters[fc] = new Set(arr);
                }
            }
        }
        // 恢复 steps 子列筛选（键=subIdx，值=白名单数组 → Set）；空对象=无筛选
        if (snap.stepsSubFilters && typeof snap.stepsSubFilters === 'object') {
            S._stepsSubFilters = {};
            for (var _ssk in snap.stepsSubFilters) {
                if (!snap.stepsSubFilters.hasOwnProperty(_ssk)) continue;
                var _ssarr = snap.stepsSubFilters[_ssk] || [];
                if (Array.isArray(_ssarr) && _ssarr.length > 0) {
                    S._stepsSubFilters[_ssk] = new Set(_ssarr);
                }
            }
        }
        if (typeof snap.searchKw === 'string') {
            S._searchKw = snap.searchKw;
            // 同步填回输入框：DOM 可能尚未就绪，统一在 DOMContentLoaded / 下一帧写回
            var _writeBack = function () {
                var inp = document.getElementById('searchInput');
                if (inp && S._searchKw) inp.value = S._searchKw;
                if (typeof updateSearchClear === 'function') updateSearchClear();
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', _writeBack, { once: true });
            } else {
                // 已就绪：用 rAF 把回填推到下一帧，确保 init 流程已建好工具栏
                if (typeof requestAnimationFrame === 'function') requestAnimationFrame(_writeBack);
                else _writeBack();
            }
        }
        if (typeof snap.scrollTop === 'number' && snap.scrollTop > 0) {
            S._pendingScrollTop = snap.scrollTop;
        }
        // 恢复步骤展开/折叠状态
        if (typeof snap.stepsExpanded === 'boolean') {
            S._stepsExpanded = snap.stepsExpanded;
            var _expandBtn2 = document.getElementById('expandStepsBtn');
            if (_expandBtn2) _expandBtn2.textContent = S._stepsExpanded ? '收起步骤' : '展开步骤';
        }
        // 恢复 steps 子列宽：仅当数组长度=5 且元素均为正数时才接受，避免臏数据引发布局错位
        if (Array.isArray(snap.stepsSubW) && snap.stepsSubW.length === 5) {
            var _ok = true;
            for (var _si = 0; _si < 5; _si++) {
                if (typeof snap.stepsSubW[_si] !== 'number' || snap.stepsSubW[_si] < 20) { _ok = false; break; }
            }
            if (_ok) S._stepsSubW = snap.stepsSubW.slice();
        }
    } catch (err) { dbg('loadUiState error', err && err.message); }
}

var _persistTimer = null;
function persistUiStateDebounced() {
    if (_persistTimer) return;
    // 滚动期间高频触发：用稍宽松的窗口减少 setState 调用次数。
    _persistTimer = setTimeout(function () {
        _persistTimer = null;
        persistUiStateNow();
    }, 600);
}
function persistUiStateNow() {
    try {
        if (!S.vscode || !S.vscode.getState || !S.vscode.setState) return;
        var raw = S.vscode.getState() || {};
        var cont = document.getElementById('tableContainer');
        var cf = {};
        if (S._colFilters) {
            for (var fc in S._colFilters) {
                if (S._colFilters.hasOwnProperty(fc) && S._colFilters[fc] instanceof Set) {
                    cf[fc] = Array.from(S._colFilters[fc]);
                }
            }
        }
        // 序列化 steps 子列筛选：Set → 数组；空 Set/无键跳过
        var ssf = {};
        if (S._stepsSubFilters) {
            for (var _ssk2 in S._stepsSubFilters) {
                if (!S._stepsSubFilters.hasOwnProperty(_ssk2)) continue;
                var _sset = S._stepsSubFilters[_ssk2];
                if (_sset instanceof Set && _sset.size > 0) ssf[_ssk2] = Array.from(_sset);
            }
        }
        raw[_stateKey()] = {
            colWidths: S.colWidths || {},
            rowHeights: S.rowHeights || {},
            rowExpanded: (S._rowExpanded instanceof Set) ? Array.from(S._rowExpanded) : [],
            colFilters: cf,
            stepsSubFilters: ssf,
            searchKw: S._searchKw || '',
            scrollTop: cont ? cont.scrollTop : 0,
            stepsExpanded: !!S._stepsExpanded,
            stepsSubW: (Array.isArray(S._stepsSubW) && S._stepsSubW.length === 5) ? S._stepsSubW.slice() : null
        };
        S.vscode.setState(raw);
    } catch (err) { dbg('persistUiState error', err && err.message); }
}

// 容器滚动时 debounced 写回滚动位置
function bindContainerScroll() {
    var cont = document.getElementById('tableContainer');
    if (!cont || cont._xsScrollBound) return;
    cont._xsScrollBound = true;
    cont.addEventListener('scroll', function () { persistUiStateDebounced(); }, { passive: true });
}

// 注意：这里不监听 window.focus 重新 postMessage('init')。
// 在 retainContextWhenHidden=true 模式下，webview 状态会被保留；
// 若每次 focus 都重新 init，扩展端会回包覆盖当前 S.data，从而丢失未保存的修改、撤销栈、滚动位置，
// 并在 yaml/json 多 tab 之间切换时表现为"页面互相覆盖"。

// 消息处理
window.addEventListener('message', function (e) {
    var m = e.data;
    if (!m) return;
    var _caseFileChanged = false;
    if (m.type === S.msgType) {
        // 是否为案例文件：以扩展端下发为准（动态，用户插入 testcase_id 列保存后会变 true）
        if (typeof m.isCaseFile === 'boolean') {
            _caseFileChanged = (S.isCaseFile !== m.isCaseFile);
            S.isCaseFile = m.isCaseFile;
        }
        // 文件路径切换检测：扩展端每次推数据都带上 filePath；
        // 当与当前 S.filePath 不一致时，说明：
        //   1) 首屏（S.filePath 还是 '__pending__' 占位）
        //   2) 同一 webview 实例被复用切到了另一个文件（CustomEditor 复用场景）
        // 都需要先把旧 key 的内存状态清空，再用新 key 重新 loadUiState 还原。
        // 这样可以彻底解决「同 dataType 的不同文件互相串扰列宽/行高/筛选/滚动位置」的问题。
        if (typeof m.filePath === 'string' && m.filePath && m.filePath !== S.filePath) {
            // 切换前先把当前 key 的状态写一次（避免丢失最后一次未持久化的修改）
            try { if (S.filePath) persistUiStateNow(); } catch (_) { /* ignore */ }
            S.filePath = m.filePath;
            // 清空内存里旧文件残留的 UI 状态，避免下面 loadUiState 没命中时残留旧数据
            S.colWidths = {};
            S.rowHeights = {};
            S._rowExpanded = new Set();
            S._colFilters = {};
            S._stepsSubFilters = {};
            S._stepsSubW = null;
            S._searchKw = '';
            S._pendingScrollTop = 0;
            // 用新 key 重新加载该文件自己的 UI 状态（首次打开则全部为空，即默认单行）
            try { loadUiState(); } catch (_) { /* ignore */ }
            // 文件切换后刷新「展开步骤」按钮显隐（仅 YAML 显示）
            if (typeof updateExpandStepsBtnVisibility === 'function') updateExpandStepsBtnVisibility();
        }
        // 表头中英映射：数据下发时顺带更新（需在 renderTable 之前写入 S，让骨架构造拿到最新映射）
        if (m.headerLabels && typeof m.headerLabels === 'object') {
            S.headerLabels = m.headerLabels;
        }
        // future 也算用户改动：连续 Cmd+Z 把 history 撤光后，future 仍代表「可被重做的修改」，
        // 若不计入 hasUserChanges，扩展端 force=false 的自反弹帧会走 full-data 分支用 _newData 覆盖 S.data。
        var hasUserChanges = (S.mods && S.mods.size > 0)
            || (S._history && S._history.length > 0)
            || (S._future && S._future.length > 0);
        var alreadyRendered = !!(S.data && Array.isArray(S.data.headers) && S.data.headers.length > 0);
        var _curRowsLen0 = (S.data && S.data.rows && S.data.rows.length) || 0;
        dbg('📨 recv ' + m.type
            + ' force=' + !!m.force
            + ' reason=' + (m.reason || '')
            + ' external=' + !!m.externalChange
            + ' curRows=' + _curRowsLen0
            + ' mods=' + (S.mods ? S.mods.size : 0)
            + ' history=' + (S._history ? S._history.length : 0)
            + ' editing=' + S.editing);
        // 兜底重发数据场景：当切换 tab 后扩展端主动 repush 时，
        // 如果用户已有未保存修改或撤销栈，则忽略这次推送，避免覆盖用户编辑成果。
        // 例外：当扩展端带 force=true（如外部 TextEditor 修改了文件），强制覆盖以同步最新内容。
        // 用户保存的回包（saveHighlight）且本次 isCaseFile 发生翻转时，放行数据覆盖：
        // 非案例文件插入/删除 testcase_id 列后，需以回包数据刷新前端（自动放开案例功能、刷上扩展端补的
        // testcase_id 值），无需手动点刷新。常态（isCaseFile 未变）仍走 skip 保护编辑成果，避免实时
        // 自动保存每帧覆盖光标/选区。
        if (hasUserChanges && alreadyRendered && !m.force && !(m.reason === 'saveHighlight' && _caseFileChanged)) {
            dbg('⏭ skip repush (user changes)');
            // saveHighlight 等 reason 带高亮信息时，仍更新 highlightedCells / addedInfos 避免丢失
            if ('highlightedCells' in m) {
                var _hlA = HighlightUtil.parseHighlightedCells(m.highlightedCells);
                HighlightModel.setHighlightedCells(S, _hlA);
                if (!_hlA) {
                    // highlightedCells=null 表示后端 diff 无变化（数据已回到快照基线），
                    // 同步清除 detailModCellKeys 避免单元格黄色背景残留
                    // 【失败行例外】保留失败行的 detail keys：失败行数据快照未推成功，
                    // 后端 diff 认为"无变化"是相对最新落盘值的比较，但视觉上用户"改过又还没推"，
                    // 需要保留黄底叠加。这里按 testcase_id 排除失败行的所有 detail 修改标记。
                    if (S._detailModCellKeys && S._detailModCellKeys.size > 0) {
                        var _failedTsIds = S._pushFailedTsIds;
                        if (_failedTsIds && _failedTsIds.size > 0) {
                            var _tsColIdx = (S.data && S.data.headers) ? S.data.headers.indexOf('testcase_id') : -1;
                            if (_tsColIdx >= 0 && S.data && Array.isArray(S.data.rows)) {
                                var _toKeep = [];
                                S._detailModCellKeys.forEach(function (k) {
                                    var _p = String(k).split(',');
                                    var _ri = parseInt(_p[0], 10);
                                    if (!isNaN(_ri) && S.data.rows[_ri]) {
                                        var _tid = S.data.rows[_ri][_tsColIdx];
                                        if (_tid !== undefined && _tid !== null && _tid !== '' && _failedTsIds.has(String(_tid))) {
                                            _toKeep.push(k);
                                        }
                                    }
                                });
                                S._detailModCellKeys.clear();
                                for (var _kk = 0; _kk < _toKeep.length; _kk++) S._detailModCellKeys.add(_toKeep[_kk]);
                            } else {
                                S._detailModCellKeys.clear();
                            }
                        } else {
                            S._detailModCellKeys.clear();
                        }
                    }
                }
            }
            // 合并后端下发的新增行信息：先清空再重建，确保 _addedRowSet 与扩展端 diff 结果完全一致，
            // 避免旧索引残留导致非新增行被误标绿（undo / 行列增删后索引错位场景）。
            if ('addedInfos' in m) {
                var _rowIdxList = [];
                if (m.addedInfos && Array.isArray(m.addedInfos) && m.addedInfos.length > 0) {
                    S._addedInfos = m.addedInfos;
                    for (var _ai = 0; _ai < m.addedInfos.length; _ai++) {
                        _rowIdxList.push(m.addedInfos[_ai].rowIndex);
                    }
                } else {
                    S._addedInfos = [];
                }
                // 统一走门面：clear + rebuild + 时间戳，避免多个字段漏更新
                HighlightModel.setAddedRows(S, _rowIdxList);
                // 没有新增行数据时自动关闭"仅看新增行"筛选
                if ((!S._addedRowSet || S._addedRowSet.size === 0) && S._addedOnly) {
                    S._addedOnly = false;
                }
            }
            // 用户标记更新
            // 跳过条件：
            //   1) reason='saveHighlight'/'pushSuccess'：扩展端同一文件的 save 与 setMarkRects handler 并发执行，
            //      Data 帧中的 userMarks 可能是«setMarks 写盘之前»的旧快照，会覆盖 redo/mark 后的最新状态。
            //   2) «标记保护期»未过期（undo/redo 刚触发）：同样避免丢弃最新状态。
            // 真正可靠的 marks 最终会通过 'userMarksUpdated' 消息抵达。
            var _inGuard0 = (S._markGuardUntil && Date.now() < S._markGuardUntil);
            var _skipReason0 = (m.reason === 'saveHighlight' || m.reason === 'pushSuccess');
            if ('userMarks' in m && !_skipReason0 && !_inGuard0) {
                // P7：rects 替换与缓存失效收敛到 HighlightModel.applyUserMarksPayload
                HighlightModel.applyUserMarksPayload(S, m.userMarks);
            } else if ('userMarks' in m && (_skipReason0 || _inGuard0)) {
                dbg('⏭ skip userMarks override (skip-data) reason=' + (m.reason || '') + ' inGuard=' + !!_inGuard0 + ' incoming=' + ((m.userMarks && m.userMarks.length) || 0) + ' local=' + ((S._userMarks && S._userMarks.rects && S._userMarks.rects.length) || 0));
            }
            // B3：编辑期主动校验（reason='editValidation'）等场景下的 pushFailures 更新
            //   —— 即便处于 skip-data 分支，也要让失败盘刷新生效，否则用户改好后仍显示旧红/黄。
            //   走 HighlightModel.applyPushFailuresPayload 顺带写 severity Map。
            if ('pushFailures' in m) {
                HighlightModel.applyPushFailuresPayload(S, m.pushFailures);
            }
            renderTable();
            return;
        }
        var _newData = decodePayload(m.data) || { headers: [], rows: [] };
        if (!_newData.headers) _newData.headers = [];
        if (!_newData.rows) _newData.rows = [];
        // 最后防线：force=true 强推但新数据 0 行 + 当前已有数据，疑似 fs 写入中间态被读到，
        // 拒绝覆盖以避免界面突然变空（扩展端 push-find/onDidSaveTextDocument 自反弹场景）。
        var _curRowsLen = (S.data && S.data.rows && S.data.rows.length) || 0;
        if (m.force && _newData.rows.length === 0 && _curRowsLen > 0) {
            dbg('⏭ skip suspicious empty repush newRows=0 curRows=' + _curRowsLen + ' reason=' + (m.reason || ''));
            return;
        }
        // 设计契约：前端编辑实时保存（saved 后 mods 即清空），外部修改保存后切回 webview 自动加载最新文件数据。
        // 因此对 force=true 的外部变更/可见切换，统一直接覆盖前端，不再弹冲突弹窗。
        S.data = _newData;
        dbg('🎨 render rows=' + S.data.rows.length + ' force=' + !!m.force + ' reason=' + (m.reason || ''));
        // 数据到达后按最新表头刷新「展开步骤」按钮显隐（YAML 且有 steps 列才显示）
        if (typeof updateExpandStepsBtnVisibility === 'function') updateExpandStepsBtnVisibility();
        // 非案例文件（不含 testcase_id）限制功能：隐藏/禁用推送、格式校验、展开步骤、删除等
        if (typeof applyNonCaseRestrictions === 'function') applyNonCaseRestrictions();
        S.sel.clear();
        // 仅在数据真正被外部重置/重载时清空 mods；saveHighlight / pushSuccess / reload
        // 这类"自反弹或用户主动 refresh"场景数据其实未变（已落盘），mods 是 webview 端的权威
        // 状态（undo/redo 后由 restoreSnapshot 写入），不要被清。
        //
        // 【为什么 reload 也要保留 mods】：
        //   用户点击"重置筛选并获取最新数据"按钮 → 扩展端 reload from webview → 磁盘数据已
        //   包含用户最近的编辑（saveFile 已完成），此时清空 S.mods / _detailModCellKeys /
        //   _modsTime 会导致失败行的"改单元格黄 / 整行橙"高亮完全丢失（时间戳竞争链路
        //   见 02a-render.js _buildRowHtml），视觉上退化为纯失败红底。
        //   语义上：reload 只重置筛选/重新加载数据，不代表放弃本地未推送修改标记。
        var _selfReboundReasons = (m.reason === 'saveHighlight' || m.reason === 'pushSuccess' || m.reason === 'reload');
        // clearAllMods：由后端在"整文件一次性提交"（如资源管理器右键推送）时显式声明，
        // 强制清空全量本地修改状态（S.mods / _detailModCellKeys / _history / _future / _addedRowSet /
        // _lastPushBatch），从源头解决 pushSuccess 帧默认"选择性保留 mods"策略与
        // "整文件推送"语义之间的冲突，无需再靠外部 clearMods 消息夹住中间帧兜底。
        if (m.clearAllMods === true) {
            // 「整文件推送」强清策略：详见 HighlightModel.resetForFullPush 说明
            HighlightModel.resetForFullPush(S);
        } else if (!_selfReboundReasons) {
            S.mods.clear();
            S._detailModCellKeys.clear();
        }
        // 外部数据覆盖后，主表 steps 列已被磁盘原始文本覆盖（不再是展开格式）。
        // 但如果持久化状态是「已展开」，我们不再打回折叠态；
        // 稍后在 renderTable() 之前基于最新 detailTables.rawRowGroups 同步重新展开一次，
        // 实现「外部/可见切换/推送反弹后展开状态自愈」，无闪烁、无 toast。
        // 数据重装载：仅当列结构发生变化时才清空列筛选（避免抹掉持久化恢复的筛选）
        var _newHeadSig = (S.data.headers || []).join('\u0001');
        if (S._lastHeadSig !== _newHeadSig) {
            S._colFilters = {};
            S._lastHeadSig = _newHeadSig;
            // 列结构变化：行列宽度/高度的索引已失去意义，旧的推送失败/批次集合也归零，避免穿透到新文件
            S.colWidths = {};
            S.rowHeights = {};
            S._stepsSubW = null;
            // 子列筛选与主表列筛选正交，列结构变化不影响子列 idx（永远是 1/2/3），故不清空
            // 若希望列结构变化时也重置子列筛选，取消下一行注释即可
            // S._stepsSubFilters = {};
            // 「列结构变化」重置策略：详见 HighlightModel.resetOnColumnChange 说明
            HighlightModel.resetOnColumnChange(S);
        }
        // 高亮信息更新（必须在 _lastHeadSig 检查之后，避免首次 init 被列变化分支覆盖）
        // 仅在字段存在时更新：visible/reload 等不带 highlightedCells 时保留已有高亮
        if ('highlightedCells' in m) {
            var _hlB = HighlightUtil.parseHighlightedCells(m.highlightedCells);
            HighlightModel.setHighlightedCells(S, _hlB);
        }
        // 推送失败标记：从扩展端持久化文件（push-failures.json）下发，按 testcase_id 关联。
        // 字段存在则覆盖恢复整套失败映射；不存在则保留前端现有内存集合。
        // 新版 entry value 为 { reason, timestamp }；旧版可能为字符串 reason，做兼容。
        // P7：格式兼容 + 三件套重建收敛到 HighlightModel.applyPushFailuresPayload
        if ('pushFailures' in m) {
            HighlightModel.applyPushFailuresPayload(S, m.pushFailures);
        }
        // 新增行信息（快照中不存在但当前数据中出现的行）
        // 与 skip-data 分支共用门面，避免两套实现漂移。
        if ('addedInfos' in m) {
            var _fullDataAddedRows = [];
            if (m.addedInfos && Array.isArray(m.addedInfos) && m.addedInfos.length > 0) {
                S._addedInfos = m.addedInfos;
                for (var ai = 0; ai < m.addedInfos.length; ai++) {
                    _fullDataAddedRows.push(m.addedInfos[ai].rowIndex);
                }
            } else {
                S._addedInfos = [];
            }
            HighlightModel.setAddedRows(S, _fullDataAddedRows);
            // 没有新增行时自动关闭"仅看新增行"筛选
            if ((!S._addedRowSet || S._addedRowSet.size === 0) && S._addedOnly) {
                S._addedOnly = false;
            }
        }
        // 用户标记高亮（持久化数据）
        var _inGuard1 = (S._markGuardUntil && Date.now() < S._markGuardUntil);
        var _skipReason1 = (m.reason === 'saveHighlight' || m.reason === 'pushSuccess');
        if ('userMarks' in m && !_skipReason1 && !_inGuard1) {
            // P7：rects 替换与缓存失效收敛到 HighlightModel.applyUserMarksPayload
            HighlightModel.applyUserMarksPayload(S, m.userMarks);
        } else if ('userMarks' in m && (_skipReason1 || _inGuard1)) {
            dbg('⏭ skip userMarks override (full-data) reason=' + (m.reason || '') + ' inGuard=' + !!_inGuard1 + ' incoming=' + ((m.userMarks && m.userMarks.length) || 0) + ' local=' + ((S._userMarks && S._userMarks.rects && S._userMarks.rects.length) || 0));
        }
        // ⚠ 关键修复：clearHistory() 不能无条件执行。
        // 走到这个 full-data 分支的 Data 帧也包括 webview 自身 save 触发的 'saveHighlight' 自反弹
        // （此时 hasUserChanges=false：因为 undo/redo 后 history.length 可能为 0、mods 也已 clear）。
        // 这种自反弹帧里的数据其实就是 webview 刚发出的 S.data，不是真正的"外部数据重置"，
        // 一旦 clearHistory() 会把 undo 后压入 _future 的快照清空，导致紧接的 Cmd+Y/Ctrl+Y 找不到 future
        // 直接 toast "没有可重做的操作"，看上去像 redo 失效。
        // 仅在「真正的数据重置场景」清空撤销栈：init / 外部变更 / 推送成功 / 重置刷新。
        var _resetReasons = ['init', 'reload', 'pushSuccess'];
        var _isExternal = (typeof m.reason === 'string') && (m.reason.indexOf('externalChange') === 0);
        if (_resetReasons.indexOf(m.reason) >= 0 || _isExternal) {
            clearHistory();
            dbg('🧹 clearHistory by reason=' + (m.reason || ''));
        } else {
            dbg('🛡 keep history/future (reason=' + (m.reason || '') + ' history=' + S._history.length + ' future=' + S._future.length + ')');
        }
        // ── 展开步骤「视图对齐」──
        // 外部/切回/推送反弹场景，S.data 已被磁盘原始文本覆盖，steps 列此刻是折叠形态。
        // 若持久化的 _stepsExpanded 为 true，_alignStepsExpansion 会在下面 renderTable 之前
        // 同步把展开文本写回，实现「切回/首屏/推送后展开态自愈」，无闪烁、无 toast、无重复渲染。
        _alignStepsExpansion();
        renderTable();
        // 用户主动点击 “重置筛选并获取最新数据” 时，给出明确的成功反馈
        if (m.reason === 'reload' && typeof showToast === 'function') {
            showToast('已获取最新数据并重置筛选', 'success');
        }
    } else if (m.type === 'attachmentUploadProgress') {
        // F13 · 附件逐文件上传进度：由附件管理弹窗消费，不触发整表重绘。
        if (typeof onAttachmentUploadProgress === 'function') onAttachmentUploadProgress(m);
    } else if (m.type === 'attachmentUploadResult') {
        // F13 · 附件上传终包：成功项写入案例，失败项保留在弹窗中可重试。
        if (typeof onAttachmentUploadResult === 'function') onAttachmentUploadResult(m);
    } else if (m.type === 'confirmDeleteRowsResult') {
        // 删除前的线上预检回包：存在「执行/缺陷」关联的案例走表格二次确认；
        // 确认接口仅返回 type=3（案例从未推送过 TMS，无任何线上记录/关联）→ skipConfirm:true，
        //   前端**不展示**案例确认界面，直接执行删除，删除结果界面照常展示（与案例文件删除路径一致）；
        // 预检「无结论」时由 requestDeleteConfirm 内部降级为简单确认；
        // 预检「等待超时」时 requestDeleteConfirm 已清空 S._deleteConfirmCb 并弹出
        //   「获取确认结果超时」提示（重试/取消），此处迟到的回包因 cb 为空而安全跳过；
        // 预检「明确失败」（blocked:true，扩展端已弹模态框告知）时前端直接取消删除，
        // **不再**弹任何确认框，避免与扩展端的提示弹窗叠加成"两个弹窗同框"。
        var _ok = !!m.ok;
        var _items = Array.isArray(m.items) ? m.items : [];
        var _blocked = !!m.blocked;
        var _skipConfirm = !!m.skipConfirm;
        console.log('[recv confirmDeleteRowsResult] ok=', _ok, 'items=', _items.length,
            'blocked=', _blocked, 'skipConfirm=', _skipConfirm, 'errorMessage=', m.errorMessage || '');
        if (typeof S._deleteConfirmCb === 'function') {
            S._deleteConfirmCb({
                ok: _ok,
                items: _items,
                errorMessage: m.errorMessage || '',
                blocked: _blocked,
                unbound: !!m.unbound,
                skipConfirm: _skipConfirm,
            });
        }
    } else if (m.type === 'deleteRowsResult') {
        // 扩展端删除接口回包：成功行真正删除，失败行取消置灰保留（置灰+划线 + 失败原因）
        var _synced = Array.isArray(m.synced) ? m.synced : [];
        var _failed = Array.isArray(m.failed) ? m.failed : [];
        // reasons: [[tsId, reason], ...] 失败原因映射
        var _reasons = (m.reasons && Array.isArray(m.reasons)) ? m.reasons : [];
        console.log('[recv deleteRowsResult] synced=', JSON.stringify(_synced), 'failed=', JSON.stringify(_failed), 'reasons=', JSON.stringify(_reasons));
        if (typeof applyDeleteRowsResult === 'function') {
            applyDeleteRowsResult(_synced, _failed, _reasons);
        }
    } else if (m.type === 'saved') {
        dbg('📨 recv saved curRows=' + ((S.data && S.data.rows && S.data.rows.length) || 0)
            + ' mods=' + (S.mods ? S.mods.size : 0)
            + ' history=' + (S._history ? S._history.length : 0));
        // 【修复：折叠态/主表编辑后黄底消失】（方案 A：S.mods 与 _detailModCellKeys 对齐语义）
        //   旧实现在此处 S.mods.clear()，导致：
        //     - 折叠态修改主表单元格 → S.mods.add → saveFile → patchCell 显现黄底
        //     - saved 到达 → S.mods.clear → renderTable → _hasMod=false → 黄底消失
        //   _detailModCellKeys 已证明「保留到推送成功」是正确语义（详见 149 行注释）。
        //   折叠态和展开态编辑本质是同一种「未推送修改」，应有一致视觉反馈。
        //   现在保留 S.mods，让「改动已产生但尚未再次推送」的黄底一直显示，
        //   直到用户再次推送成功后由 05a-push-result.js 按 tsId 精确清理（第 51/253 行）。
        //   undo/redo 有独立快照恢复机制，不受影响。
        renderTable();
        // showToast 是单节点「后写覆盖前」实现。renderTable 在列筛选失配时会弹 warning
        // （02a-render.js:63-69），路径列改值后极易触发；若先弹成功会被它顶掉。
        // 因此把「保存成功」放在 renderTable 之后，保证用户能看到保存结果。
        showToast('保存成功', 'success');
    } else if (m.type === 'saveError') {
        dbg('📨 recv saveError: ' + (m.message || ''));
        showToast('保存失败: ' + (m.message || ''), 'error');
    } else if (m.type === 'headerLabelsUpdated') {
        // 配置项 / 工作区 .plugin/.tms/headerLabels.json 变更后热更新表头别名
        if (m.headerLabels && typeof m.headerLabels === 'object') {
            S.headerLabels = m.headerLabels;
            try { renderTable(); } catch (_) { /* ignore */ }
        }
    } else if (m.type === 'userMarksUpdated') {
        // 用户标记更新：从扩展端推送最新的标记列表。
        // 在「标记保护期」内，如果收到「从非空变空」的覆盖事件，极可能是 setMarks([])/clearMarks
        // 与后续 setMarks(有标记) 写盘事件错位返馆，干脆在此期间保留本地状态（本地是 restoreSnapshot
        // 同步写入的权威值）。真正的最新值仍可由后续到达的 userMarksUpdated 覆盖。
        var _inGuard2 = (S._markGuardUntil && Date.now() < S._markGuardUntil);
        var _incomingLen = (m.userMarks && Array.isArray(m.userMarks)) ? m.userMarks.length : 0;
        var _localLen = (S._userMarks && S._userMarks.rects) ? S._userMarks.rects.length : 0;
        if (_inGuard2 && _incomingLen === 0 && _localLen > 0) {
            dbg('⏭ skip userMarksUpdated empty during guard (local=' + _localLen + ')');
            try { renderTable(); } catch (_) { /* ignore */ }
            return;
        }
        // P7：rects 替换与缓存失效收敛到 HighlightModel.applyUserMarksPayload
        HighlightModel.applyUserMarksPayload(S, m.userMarks);
        dbg('🖍 userMarksUpdated applied len=' + _incomingLen + ' inGuard=' + !!_inGuard2);
        try { renderTable(); } catch (_) { /* ignore */ }
    } else if (m.type === 'preValidateGate') {
        // 推送前置校验窗口（B5）：由扩展端在 stepPreValidate 之后、剔除之前触发。
        // 展示 error/warn 分栏，等待用户点击「取消」或「忽略并继续」。
        // 用户决策通过 preValidateGateResponse 消息回传给扩展端，最终 resolve runPush 的阻塞点。
        console.log('[推送诊断][webview] 收到 preValidateGate | gateId=' + (m.gateId || '(空)') + ' failures=' + (Array.isArray(m.failures) ? m.failures.length : 0));
        // 清除"推送中…"toast 延迟计时器：既然要弹前置校验窗口，就不能再抢跑弹 toast，
        // 否则用户点"取消"后会看到闪现的推送中提示，破坏"取消 = 什么都没发生"的心智契约。
        if (S._pushToastTimer) { try { clearTimeout(S._pushToastTimer); } catch (_) {} S._pushToastTimer = null; }
        if (typeof showPreValidateGateModal === 'function') {
            showPreValidateGateModal(m);
        } else {
            // 兜底：脚本未加载 → 直接回复 continue，避免推送悬挂
            if (m.gateId && S.vscode) {
                S.vscode.postMessage({ type: 'preValidateGateResponse', gateId: m.gateId, decision: 'continue' });
            }
        }
    } else if (m.type === 'toast') {
        // 扩展侧轻量提示（如「格式校验通过」），直接复用前端 showToast
        if (typeof showToast === 'function') showToast(m.text, m.level);
    } else if (m.type === 'pushDone') {
        // 推送流程结束钩子（隐藏 loading 等）。
        S._pushing = false;
        // 清理延迟 toast 计时器：即便推送极快返回，也不再补弹「推送中…」
        if (S._pushToastTimer) { try { clearTimeout(S._pushToastTimer); } catch (_) {} S._pushToastTimer = null; }
        if (typeof updatePushBtn === 'function') updatePushBtn();
        // 安全网：pushDone 到达时主动清理本批修改高亮。
        // pushResult 中也有相同逻辑，此处作为兜底确保所有推送完成路径都清理。
        // 不置空 _lastPushBatchRowIndices / _lastPushBatchTsIds，留给 pushResult 完整消费。
        var pdRowIndices = S._lastPushBatchRowIndices;
        if ((!pdRowIndices || pdRowIndices.length === 0) && S._lastPushBatchTsIds && S._lastPushBatchTsIds.size > 0) {
            var pdTsCol = (S.data && S.data.headers ? S.data.headers.indexOf('testcase_id') : -1);
            if (pdTsCol >= 0) {
                pdRowIndices = [];
                for (var pdRi = 0; pdRi < (S.data.rows && S.data.rows.length || 0); pdRi++) {
                    var pdTid = (S.data.rows[pdRi] || [])[pdTsCol];
                    if (pdTid !== undefined && pdTid !== null && pdTid !== '' && S._lastPushBatchTsIds.has(String(pdTid))) {
                        pdRowIndices.push(pdRi);
                    }
                }
            }
        }
        if (pdRowIndices && pdRowIndices.length > 0) {
            var pdModsToDelete = [];
            S.mods.forEach(function (key) {
                var commaIdx = key.indexOf(',');
                if (commaIdx > -1 && pdRowIndices.indexOf(parseInt(key.substring(0, commaIdx), 10)) !== -1) {
                    pdModsToDelete.push(key);
                }
            });
            pdModsToDelete.forEach(function (k) { S.mods.delete(k); });
            if (S._detailModCellKeys && S._detailModCellKeys.size > 0) {
                var pdDetailToDelete = [];
                S._detailModCellKeys.forEach(function (key) {
                    var commaIdx = key.indexOf(',');
                    if (commaIdx > -1 && pdRowIndices.indexOf(parseInt(key.substring(0, commaIdx), 10)) !== -1) {
                        pdDetailToDelete.push(key);
                    }
                });
                pdDetailToDelete.forEach(function (k) { S._detailModCellKeys.delete(k); });
            }
            // 清除已推送行的新增高亮（推送后不再是"新"增行）
            if (S._addedRowSet && S._addedRowSet.size > 0) {
                pdRowIndices.forEach(function (ri) { S._addedRowSet.delete(ri); });
            }
            try { renderTable(); } catch (_) {}
        }
    } else if (m.type === 'pushResult') {
        // === 双发检测（2026-07-26 加固） ===
        // 后端 onComplete 曾同时 showPushResult + 裸 postMessage 发过两次同源 pushResult，
        // 导致 05a 消费两遍：第二次因 _lastPushBatchTsIds 已被首次消费清空，会用当前时间戳
        // 重刷 _pushFailedTime → 与 modified/added 高亮时间戳竞争 → 视觉错乱。
        // 此处在 500ms 内若重复收到 pushResult，则打警告到 console 便于排查（不阻断流程）。
        var _prNow = Date.now();
        if (S._lastPushResultRecvAt && (_prNow - S._lastPushResultRecvAt) < 500) {
            console.warn('[推送诊断][webview] ⚠ 500ms 内重复收到 pushResult！间隔=' + (_prNow - S._lastPushResultRecvAt) + 'ms'
                + ' | 上次 failures=' + (S._lastPushResultFailuresCnt || 0)
                + ' | 本次 failures=' + (m.failures ? m.failures.length : 0)
                + ' → 疑似扩展端仍在双发，请核查 BaseEditorProvider.onComplete 与 pushHandler。');
        }
        S._lastPushResultRecvAt = _prNow;
        S._lastPushResultFailuresCnt = (m.failures ? m.failures.length : 0);
        // 清理延迟 toast 计时器：结果已到，不再补弹「推送中…」
        if (S._pushToastTimer) { try { clearTimeout(S._pushToastTimer); } catch (_) {} S._pushToastTimer = null; }
        console.log('[推送诊断][webview] 收到 pushResult | successCount=' + (m.successCount || 0) + ' total=' + (m.total != null ? m.total : '?') + ' failures.length=' + (m.failures ? m.failures.length : 0) + ' failures.tsIds=' + (m.failures ? m.failures.map(function (f) { return f.tsId; }).join(',') : ''));
        console.log('[推送诊断][webview] pushResult 前置状态 | _lastPushBatchTsIds=' + (S._lastPushBatchTsIds ? Array.from(S._lastPushBatchTsIds).join(',') : '(null)')
            + ' | _lastPushBatchRowIndices=' + (S._lastPushBatchRowIndices ? '[' + S._lastPushBatchRowIndices.join(',') + ']' : '(null)')
            + ' | _pushFailedTsIds(before)=' + (S._pushFailedTsIds ? Array.from(S._pushFailedTsIds).join(',') : '(空)'));
        S._pushing = false;
        if (typeof updatePushBtn === 'function') updatePushBtn();
        // 保险：若 _lastPushBatchRowIndices 意外丢失，用 _lastPushBatchTsIds 反推，确保 showPushResultModal 能正确清理
        if ((!S._lastPushBatchRowIndices || S._lastPushBatchRowIndices.length === 0)
            && S._lastPushBatchTsIds && S._lastPushBatchTsIds.size > 0) {
            var _tsColFix = (S.data && S.data.headers ? S.data.headers.indexOf('testcase_id') : -1);
            if (_tsColFix >= 0) {
                var _rebuilt = [];
                for (var _ri = 0; _ri < (S.data.rows && S.data.rows.length || 0); _ri++) {
                    var _tid = (S.data.rows[_ri] || [])[_tsColFix];
                    if (_tid !== undefined && _tid !== null && _tid !== '' && S._lastPushBatchTsIds.has(String(_tid))) {
                        _rebuilt.push(_ri);
                    }
                }
                if (_rebuilt.length > 0) S._lastPushBatchRowIndices = _rebuilt;
            }
        }
        showPushResultModal(m);
    } else if (m.type === 'deleteResult') {
        // 删除结果弹窗（与推送结果弹窗同款样式，但独立于推送状态，见 05f-delete-result.js）
        try {
            if (typeof showDeleteResultModal === 'function') {
                showDeleteResultModal(m);
            }
        } catch (_e) { /* ignore */ }
    } else if (m.type === 'pushError') {
        S._pushing = false;
        // 清理延迟 toast 计时器：错误已到达，不再补弹「推送中…」
        if (S._pushToastTimer) { try { clearTimeout(S._pushToastTimer); } catch (_) {} S._pushToastTimer = null; }
        if (typeof updatePushBtn === 'function') updatePushBtn();
        // pushError 同样属于推送完成，清理本批修改高亮
        var peRowIndices = S._lastPushBatchRowIndices;
        // 兜底：行索引丢失时从 _lastPushBatchTsIds 反推
        if ((!peRowIndices || peRowIndices.length === 0) && S._lastPushBatchTsIds && S._lastPushBatchTsIds.size > 0) {
            var peTsCol = (S.data && S.data.headers ? S.data.headers.indexOf('testcase_id') : -1);
            if (peTsCol >= 0) {
                peRowIndices = [];
                for (var peRi = 0; peRi < (S.data.rows && S.data.rows.length || 0); peRi++) {
                    var peTid = (S.data.rows[peRi] || [])[peTsCol];
                    if (peTid !== undefined && peTid !== null && peTid !== '' && S._lastPushBatchTsIds.has(String(peTid))) {
                        peRowIndices.push(peRi);
                    }
                }
            }
        }
        if (peRowIndices && peRowIndices.length > 0) {
            var peModsToDelete = [];
            S.mods.forEach(function (key) {
                var commaIdx = key.indexOf(',');
                if (commaIdx > -1 && peRowIndices.indexOf(parseInt(key.substring(0, commaIdx), 10)) !== -1) {
                    peModsToDelete.push(key);
                }
            });
            peModsToDelete.forEach(function (k) { S.mods.delete(k); });
            if (S._detailModCellKeys && S._detailModCellKeys.size > 0) {
                var peDetailToDelete = [];
                S._detailModCellKeys.forEach(function (key) {
                    var commaIdx = key.indexOf(',');
                    if (commaIdx > -1 && peRowIndices.indexOf(parseInt(key.substring(0, commaIdx), 10)) !== -1) {
                        peDetailToDelete.push(key);
                    }
                });
                peDetailToDelete.forEach(function (k) { S._detailModCellKeys.delete(k); });
            }
            // 清除已推送行的新增高亮
            if (S._addedRowSet && S._addedRowSet.size > 0) {
                peRowIndices.forEach(function (ri) { S._addedRowSet.delete(ri); });
            }
            S._lastPushBatchRowIndices = null;
        }
        S._lastPushBatchTsIds = null;
        try { renderTable(); } catch (_) {}
        showToast('推送失败: ' + (m.message || ''), 'error');
    } else if (m.type === 'showModal') {
        showXsInfoModal(m.modalType || 'info', m.title || '', m.message || '');
    } else if (m.type === 'clearAllHighlights') {
        // 「clearAllHighlights 消息」全清策略：详见 HighlightModel.resetAllHighlights 说明
        HighlightModel.resetAllHighlights(S);
        // 高亮源全清后，与之绑定的过滤开关也需要复位，否则页面变空但按钮仍激活，
        // 用户看不到任何行且无提示。与 _restorePushFailures / addedInfos
        // 分支「数据没了就关 toggle」保持一致的语义。UI toggle 属于视图状态，
        // 不并入 HighlightModel。
        if (S._failedOnly) S._failedOnly = false;
        if (S._modifiedOnly) S._modifiedOnly = false;
        if (S._addedOnly) S._addedOnly = false;
        if (S._markedOnly) S._markedOnly = false;
        try { renderTable(); } catch (_) {}
    }
});

// 推送结果统一由扩展端通过独立 webview 弹窗展示，前端不再处理 pushSuccess。

function decodePayload(payload) {
    if (!payload) return {};
    if (!Array.isArray(payload) && typeof payload === 'object') return payload;
    try {
        var bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
        return JSON.parse(new TextDecoder('utf-8').decode(bytes));
    } catch (err) {
        console.error('[editor] 解析数据失败:', err);
        return {};
    }
}


// ==================== 工具函数 ====================
function escapeHtml(str) {
    var s = String(str);
    // 一次正则 表查表，与多次 replace 路径业务等价但性能略优
    return s.replace(/[&<>"]/g, function (ch) {
        switch (ch) {
            case '&': return '&amp;';
            case '<': return '&lt;';
            case '>': return '&gt;';
            case '"': return '&quot;';
        }
        return ch;
    });
}
// ==================== MBT 案例冻结判定 ====================
// MBT 案例（CMBT_AITEST 平台）：严格大写 MBT + 32 位小写字母数字。
// 与 src/utils/testcaseId.ts 的 MBT_TESTCASE_ID 及 02a-render.js 的打标判定保持一致（不加 i 标志）。
var _MBT_TESTCASE_ID_RE = /^MBT[0-9a-z]{32}$/;
function isMbtTestcaseIdValue(value) {
    if (typeof value !== 'string') return false;
    return _MBT_TESTCASE_ID_RE.test(value.trim());
}
// MBT 案例冻结提示文案（业务约定：MBT 案例为业务关键案例，不允许在端到端流程中修改）
var MBT_FREEZE_NOTICE = 'MBT业务关键案例，不允许在端到端流程中修改。';

// 当前行是否为 MBT 案例：按 testcase_id 列取值判定（中文模板表头也统一为 testcase_id）。
function isMbtRow(ri) {
    if (!S || !S.data || !S.data.rows || ri == null || ri < 0 || ri >= S.data.rows.length) return false;
    var headers = S.data.headers || [];
    var ci = headers.indexOf('testcase_id');
    if (ci < 0) return false;
    return isMbtTestcaseIdValue(S.data.rows[ri] && S.data.rows[ri][ci]);
}

// 路径列索引：与后端 CASE_PATH_COLUMN_ALIASES = ['path','路径'] 对齐，精确优先、大小写兜底。
var _pathColCache = { headers: null, len: -1, ci: -1 };
function getCasePathColIndex() {
    var headers = (S && S.data && S.data.headers) || [];
    if (_pathColCache.headers === headers && _pathColCache.len === headers.length) return _pathColCache.ci;
    var ci = headers.indexOf('path');
    if (ci < 0) ci = headers.indexOf('路径');
    if (ci < 0) {
        for (var i = 0; i < headers.length; i++) {
            if (String(headers[i]).toLowerCase() === 'path') { ci = i; break; }
        }
    }
    _pathColCache.headers = headers;
    _pathColCache.len = headers.length;
    _pathColCache.ci = ci;
    return ci;
}

// F13 · 附件列索引：YAML/JSON `file_list`，CSV「附件」，同时兼容 `attachment` / `fileList`。
var _attachmentColCache = { headers: null, len: -1, ci: -1 };
function getAttachmentColIndex() {
    var headers = (S && S.data && S.data.headers) || [];
    // 缓存需同时校验引用与列数：insertCol/deleteCol 是就地 splice 同一个 headers 数组，
    // 只比对引用会让「新增 file_list 列」读回旧索引（-1），附件列的渲染/双击入口全部失效，
    // 表现就是上传没反应、刷新后才生效。重命名不改列数，故另由 invalidateColumnIndexCaches 兜底。
    if (_attachmentColCache.headers === headers && _attachmentColCache.len === headers.length) {
        return _attachmentColCache.ci;
    }
    var ci = -1;
    var preferred = ['file_list', '附件', 'attachment', 'attachments', 'fileList'];
    for (var p = 0; p < preferred.length && ci < 0; p++) {
        ci = headers.indexOf(preferred[p]);
    }
    if (ci < 0) {
        for (var i = 0; i < headers.length; i++) {
            var h = String(headers[i]).toLowerCase();
            if (h === 'file_list' || h === 'filelist' || h === 'attachment' || h === 'attachments') { ci = i; break; }
        }
    }
    _attachmentColCache.headers = headers;
    _attachmentColCache.len = headers.length;
    _attachmentColCache.ci = ci;
    return ci;
}
// 列结构变更（增 / 删 / 重命名）后必须显式失效列索引缓存：重命名不改变列数，
// 只靠上面的列数校验无法感知，会导致把某列改名为「附件」后依旧没有上传入口。
function invalidateColumnIndexCaches() {
    _attachmentColCache.headers = null;
    _attachmentColCache.len = -1;
    _attachmentColCache.ci = -1;
    // 路径列索引同属「按列名定位 + 引用缓存」，一并失效，避免新增/重命名后取到旧索引。
    _pathColCache.headers = null;
    _pathColCache.len = -1;
    _pathColCache.ci = -1;
}
function isAttachmentCol(ci) {
    return getAttachmentColIndex() === ci;
}
/**
 * 严格解析附件单元格：区分「解析失败」与「合法空数组」。
 * 上传写入必须能识别前者，否则会把新附件拼到无法解析的旧值后面，造成数据丢失。
 */
function parseAttachmentRecordsForUiStrict(value) {
    if (Array.isArray(value)) return { ok: true, records: value };
    if (typeof value === 'string') {
        var text = value.trim();
        if (!text) return { ok: true, records: [] };
        try {
            var arr = JSON.parse(text);
            return Array.isArray(arr) ? { ok: true, records: arr } : { ok: false, records: [], error: new Error('附件数据不是数组') };
        } catch (_e) {
            return { ok: false, records: [], error: _e };
        }
    }
    return { ok: true, records: [] };
}

/**
 * 与扩展端 normalizeAttachmentRecords 保持同一字段口径：
 * 只保留 fileName / fileKey / fileSize 齐全的附件记录。
 * 旧数据里混入的空对象、空字符串等不能参与展示与 concat，
 * 否则弹窗会出现多条「未命名附件」。旧数据中的 displayName 一律剔除，展示统一用 fileName。
 */
function normalizeAttachmentRecordsForUi(records) {
    if (!Array.isArray(records)) return [];
    var normalized = [];
    for (var i = 0; i < records.length; i++) {
        var raw = records[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        var fileName = String(raw.fileName == null ? '' : raw.fileName).trim();
        var fileKey = raw.fileKey == null ? '' : String(raw.fileKey);
        var fileSize = String(raw.fileSize == null ? '' : raw.fileSize).trim();
        if (!fileName || !fileKey || !/^\d+$/.test(fileSize)) continue;
        normalized.push({ fileName: fileName, fileKey: fileKey, fileSize: fileSize });
    }
    return normalized;
}

function parseAttachmentRecordsForUi(value) {
    var parsed = parseAttachmentRecordsForUiStrict(value);
    if (!parsed.ok) {
        console.error('[attachment] 附件单元格 JSON 解析失败，原值=', value, parsed.error);
    }
    return normalizeAttachmentRecordsForUi(parsed.records);
}
function formatAttachmentSummaryForUi(value) {
    var records = parseAttachmentRecordsForUi(value);
    if (!records.length) return '';
    var first = records[0] || {};
    var display = first.fileName || '附件数据异常';
    return records.length + ' 个附件：' + display;
}

// MBT 案例仅允许修改路径列；其它列（含 testcase_id 列）全部冻结。
function isMbtFrozenCell(ri, ci) {
    return isMbtRow(ri) && ci !== getCasePathColIndex();
}

function formatCellValue(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) {
        // 标量数组列的单元格：主表不再需要拼接成字符串（由 chip 渲染负责），
        // 但查找/搜索/拷贝单元格等路径仍会调用 formatCellValue，统一以 "; " 拼接。
        if (v.length === 0) return '';
        return v.map(function (x) {
            if (x === null || x === undefined) return '';
            // 对象数组：每个元素序列化为 JSON，避免出现 [object Object]
            if (typeof x === 'object') {
                try { return JSON.stringify(x); } catch (_e) { return ''; }
            }
            return String(x);
        }).join('; ');
    }
    // 普通对象：序列化为 JSON 字符串（避免 String({}) → [object Object]）
    if (typeof v === 'object') {
        try { return JSON.stringify(v); } catch (_e) { return ''; }
    }
    return String(v);
}
// 深拷贝单元格值：对象/对象数组使用 JSON 深拷贝，避免引用共享导致复制后编辑互相污染
function _deepCloneCellValue(v) {
    if (v === null || v === undefined) return v;
    if (Array.isArray(v)) {
        // 含对象元素的数组（对象数组）走 JSON 深拷贝；纯标量数组走 slice 即可
        var hasObj = false;
        for (var i = 0; i < v.length; i++) {
            if (v[i] && typeof v[i] === 'object') { hasObj = true; break; }
        }
        if (hasObj) {
            try { return JSON.parse(JSON.stringify(v)); } catch (_e) { return v.slice(); }
        }
        return v.slice();
    }
    if (typeof v === 'object') {
        try { return JSON.parse(JSON.stringify(v)); } catch (_e) { return v; }
    }
    return v;
}
// 判断某列是否为标量数组列（string[] / number[]）
function isArrayCol(ci) {
    if (!S.data || !S.data.columnTypes) return false;
    var headers = S.data.headers || [];
    var name = headers[ci];
    if (name === undefined) return false;
    var t = S.data.columnTypes[name];
    return t === 'string[]' || t === 'number[]';
}
function getArrayColKind(ci) {
    if (!S.data || !S.data.columnTypes) return null;
    var headers = S.data.headers || [];
    var name = headers[ci];
    if (name === undefined) return null;
    var t = S.data.columnTypes[name];
    return (t === 'string[]' || t === 'number[]') ? t : null;
}
// 生成 MA + hex 格式 UUID（与扩展端 utils.genUuid 实现一致）
function genUuidV4() {
    var arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    var hex = '';
    for (var i = 0; i < arr.length; i++) {
        hex += (arr[i] < 16 ? '0' : '') + arr[i].toString(16);
    }
    return 'MA' + hex;
}
function showToast(msg, type) {
    var t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.className = 'xs-toast ' + (type || '');
    t.style.display = 'block';

    // 同时只有一个隐藏定时器，避免上一条 toast 的定时器把后一条提前关掉。
    if (S._toastTimer) { try { clearTimeout(S._toastTimer); } catch (_) {} }
    S._toastTimer = setTimeout(function () {
        S._toastTimer = null;
        t.style.display = 'none';
    }, 2000);
}

// ==================== 通用信息模态框（由扩展端 showModal 驱动） ====================
var XS_INFO_ICON = { success: '✓', error: '✕', warning: '!', info: 'i' };
var XS_INFO_COLOR = { success: '#28a745', error: '#dc3545', warning: '#f0a020', info: '#0078d4' };
var XS_INFO_BG = {
    success: 'linear-gradient(180deg,#e6f4ea,#f3faf5)',
    error:   'linear-gradient(180deg,#fdecea,#fdf3f3)',
    warning: 'linear-gradient(180deg,#fef3e0,#fff8ec)',
    info:    'linear-gradient(180deg,#e8f0fe,#f3f8ff)'
};
function bindXsInfoModal() {
    if (S._xsInfoBound) return;
    S._xsInfoBound = true;
    var modal = document.getElementById('xsInfoModal');
    var close = document.getElementById('xsInfoClose');
    var ok = document.getElementById('xsInfoOkBtn');
    if (close) close.addEventListener('click', closeXsInfoModal);
    if (ok) ok.addEventListener('click', closeXsInfoModal);
    document.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') {
            var m = document.getElementById('xsInfoModal');
            if (m && m.classList.contains('show')) {
                ev.preventDefault();
                closeXsInfoModal();
            }
        }
    });
}
function showXsInfoModal(modalType, title, message) {
    bindXsInfoModal();
    var header = document.getElementById('xsInfoHeader');
    var iconEl = document.getElementById('xsInfoIcon');
    var titleEl = document.getElementById('xsInfoTitle');
    var bodyEl = document.getElementById('xsInfoBody');
    var footer = document.getElementById('xsInfoFooter');
    var extraBtns = document.getElementById('xsInfoExtraBtns');
    var type = modalType || 'info';
    var color = XS_INFO_COLOR[type] || XS_INFO_COLOR.info;
    if (header) header.style.background = XS_INFO_BG[type] || XS_INFO_BG.info;
    if (iconEl) { iconEl.textContent = XS_INFO_ICON[type] || 'i'; iconEl.style.background = color; }
    if (titleEl) titleEl.textContent = title || '提示';
    if (bodyEl) bodyEl.innerHTML = escapeHtml(message || '');
    if (extraBtns) extraBtns.innerHTML = '';
    if (footer) footer.style.display = '';
    // 隐藏 footer 里的 ok 按钮旁边不需要的额外元素
    var okBtn = document.getElementById('xsInfoOkBtn');
    if (okBtn) { okBtn.style.display = ''; okBtn.style.background = color; okBtn.style.borderColor = color; }
    var modal = document.getElementById('xsInfoModal');
    if (modal) {
        modal.classList.add('show');
        // 兜底：直接设置内联 style 保证居中显示，避免 CSS 加载顺序/特异性
        // 导致 .xs-modal-overlay.show 的 display:flex 失效、弹窗"贴左"的问题。
        modal.style.display = 'flex';
        modal.style.alignItems = 'center';
        modal.style.justifyContent = 'center';
    }
}
function closeXsInfoModal() {
    var modal = document.getElementById('xsInfoModal');
    if (modal) {
        modal.classList.remove('show');
        modal.style.display = 'none';
    }
}

