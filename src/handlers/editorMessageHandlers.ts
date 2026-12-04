/**
 * ============================================================================
 *  handlers/editorMessageHandlers.ts
 *  编辑器 webview 消息分发（表驱动）
 * ----------------------------------------------------------------------------
 *  职责：
 *    从 BaseEditorProvider.resolveCustomEditor.onDidReceiveMessage 抽出的消息处理表。
 *    每个 handler 只关心自身语义，共享的 try/catch 由外层 dispatch 统一兜底，
 *    新增消息类型只需在 buildHandlers 中加一项。
 *
 *  典型 handler 上下文（EditorMsgCtx）：
 *    - session / filePath：会话状态与路径
 *    - webviewPanel / log：VSCode 侧对象与日志
 *    - pusher：WebviewDataPusher，用于统一走 pushDataToWebview 通道
 *    - onSelfSave：写盘时刷新自保存时间戳的钩子
 *    - onReady：init 到达后 resolve panel ready promise
 *    - pushStrategy / extensionContext / typeName：pushTestCase 走既有推送策略
 *    - documentUri：openTextEditor 需要用到的原始 uri
 *    - onHeaderLabelsSubs：init 时注册的表头映射变更监听（生命周期由外层维护）
 * ============================================================================
 */
import * as vscode from 'vscode';
import * as path from 'path';
import { WebviewDataPusher } from '../services/webviewDataPusher';
import { applyDiffHighlight, type EditorSession } from '../services/diffHighlight';
import { getMarks, setMarks, clearMarks } from '../utils/markStore';
import { getHeaderLabels, onHeaderLabelsChange } from '../utils/headerLabels';
import { showSaveResult, showPushErrorModal, showModal } from '../utils/message';
import { reportDeleteResult, buildDeleteFailures, postDeleteRowsResult } from '../utils/deleteFeedback';
import type { PushFailure } from '../utils/message';
import { syncDeletedRows } from '../utils/deletedRowsStore';
import { confirmDeleteTestCase, uploadAttachmentFile } from '../services/http';
import {
    validateAttachmentCandidate,
    attachmentBaseName,
    type AttachmentRecord,
    type AttachmentUploadFailure,
} from '../utils/attachment';
import { BaseEditorProvider } from '../providers/BaseEditorProvider';
import { TelemetryService } from '../utils/telemetry';
import { caseDeletionTelemetryProps } from '../utils/telemetryProps';
import { buildErrorProps } from '../services/utils';
import { syncDeletedResultTelemetryProps } from '../utils/extensionHelpers';
import { normalizeSourceId } from '../utils/testcaseId';
import { resolveTaskInfoOrNull } from '../handlers/pushCore.stages';
import { resolvePreValidateGate } from '../preValidate';
import { requestEditValidation, type EditValidationResult } from '../preValidate/editValidationHandler';
import { TS_ID_COLUMN } from '../services/utils';
import { detectFileType, createParser, ensureTrackingColumns } from '../parsers';
import type { PushStrategy, PushContext } from '../providers/BaseEditorProvider';
import { pushDiag, showPushDiag } from '../utils/pushDiagnostics';

export interface EditorMsgCtx {
    session: EditorSession;
    /** 当前文件路径（重命名时会由外部更新，通过 getter 保持最新） */
    getFilePath: () => string;
    webviewPanel: vscode.WebviewPanel;
    documentUri: vscode.Uri;
    log: (...args: any[]) => void;
    pusher: WebviewDataPusher;
    /** 打自保存时间戳（写盘前后调用） */
    onSelfSave: () => void;
    /** init 消息到达时通知外部：panel 已 ready */
    onReady: () => void;
    /** init 消息到达时注册的表头映射订阅需要挂到外部生命周期上 */
    registerHeaderLabelsSubs: (subs: vscode.Disposable[]) => void;
    /** pushTestCase 需要用到的推送策略与扩展上下文 */
    pushStrategy: PushStrategy;
    extensionContext?: vscode.ExtensionContext;
    /** 用于 dispose 顶层错误弹窗中的类型名（如 "CSV" / "YAML"） */
    typeName: string;
}

type Handler = (msg: any, ctx: EditorMsgCtx) => Promise<void> | void;

/**
 * 构造消息类型 -> handler 表。
 * 表驱动的好处：
 *   - 新增消息类型只需在此加一项；
 *   - 外层 dispatchEditorMessage 统一处理未知类型/异常。
 */
function buildHandlers(): Record<string, Handler> {
    return {
        init: handleInit,
        save: handleSave,
        pushTestCase: handlePushTestCase,
        openTextEditor: handleOpenTextEditor,
        reload: handleReload,
        mark: handleMark,
        setMarkRects: handleSetMarkRects,
        clearAllMarks: handleClearAllMarks,
        deleteRows: handleDeleteRows,
        deleteRowsLocalOnly: handleDeleteRowsLocalOnly,
        confirmDeleteRows: handleConfirmDeleteRows,
        chooseAttachmentFiles: handleChooseAttachmentFiles,
        uploadAttachmentFiles: handleUploadAttachmentFiles,
        preValidateGateResponse: handlePreValidateGateResponse,
        runFormatValidation: handleRunFormatValidation,
        telemetry: handleTelemetry,
    };
}

const HANDLERS = buildHandlers();

/**
 * webview 埋点转发：前端通过 postMessage({ type:'telemetry', eventName, properties }) 上报，
 * 这里转交 TelemetryService 走统一上报通道（与扩展端其它埋点一致）。
 */
async function handleTelemetry(msg: any, _ctx: EditorMsgCtx): Promise<void> {
    const eventName = msg?.eventName;
    if (!eventName || typeof eventName !== 'string') return;
    const properties = (msg?.properties && typeof msg.properties === 'object') ? msg.properties : {};
    TelemetryService.sendTelemetryEvent(eventName, properties);
}

/** ============ 案例附件上传 ============ */

function postAttachmentFrame(ctx: EditorMsgCtx, type: string, payload: Record<string, any>): void {
    ctx.webviewPanel.webview.postMessage({ type, ...payload });
}

/**
 * 逐文件上传附件并回传进度 / 结果。
 * 成功项写入案例由 webview 负责；扩展端只负责上传与返回归一化后的记录。
 */
async function runAttachmentUploads(
    filePaths: string[],
    ctx: EditorMsgCtx,
    requestId: string,
): Promise<void> {
    const items: AttachmentRecord[] = [];
    const failures: AttachmentUploadFailure[] = [];
    const total = filePaths.length;
    TelemetryService.sendTelemetryEvent('editor.attachmentUpload.init', {
        requestId,
        count: String(total),
    });

    for (let i = 0; i < total; i++) {
        const filePath = filePaths[i];
        const fileName = attachmentBaseName(filePath);
        postAttachmentFrame(ctx, 'attachmentUploadProgress', {
            requestId, current: i + 1, total, fileName, status: 'uploading',
        });
        const localError = validateAttachmentCandidate(fileName);
        if (localError) {
            failures.push({ fileName, filePath, message: localError });
            postAttachmentFrame(ctx, 'attachmentUploadProgress', {
                requestId, current: i + 1, total, fileName, status: 'error', message: localError,
            });
            continue;
        }
        try {
            const record = await uploadAttachmentFile(filePath);
            // 案例存储与界面展示统一使用 fileName，不额外写 displayName。
            items.push(record);
            postAttachmentFrame(ctx, 'attachmentUploadProgress', {
                requestId, current: i + 1, total, fileName, status: 'success',
            });
        } catch (err: any) {
            console.error('[attachment] 上传失败:', filePath, err);
            const message = err?.message
                ? String(err.message)
                : (typeof err === 'string' && err ? err : '附件上传失败（无错误详情）');
            failures.push({ fileName, filePath, message });
            postAttachmentFrame(ctx, 'attachmentUploadProgress', {
                requestId, current: i + 1, total, fileName, status: 'error', message,
            });
        }
    }

    const ok = failures.length === 0 && items.length > 0;
    postAttachmentFrame(ctx, 'attachmentUploadResult', {
        requestId, ok, canceled: false, items, failures,
    });
    TelemetryService.sendTelemetryEvent(
        failures.length === 0 ? 'editor.attachmentUpload.synced' : 'editor.attachmentUpload.partial',
        {
            requestId,
            count: String(total),
            successCount: String(items.length),
            failCount: String(failures.length),
        },
    );
}

/** webview 点击「选择文件」：扩展端弹原生文件选择框后逐文件全部上传。 */
async function handleChooseAttachmentFiles(msg: any, ctx: EditorMsgCtx): Promise<void> {
    const requestId = typeof msg?.data?.requestId === 'string' ? msg.data.requestId : '';
    const selection = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: '选择附件',
    });
    if (!selection || selection.length === 0) {
        postAttachmentFrame(ctx, 'attachmentUploadResult', {
            requestId, ok: false, canceled: true, items: [], failures: [],
        });
        return;
    }
    await runAttachmentUploads(selection.map(uri => uri.fsPath), ctx, requestId);
}

/** webview 对失败项点击「重试」：直接用上次的本地路径重新上传。 */
async function handleUploadAttachmentFiles(msg: any, ctx: EditorMsgCtx): Promise<void> {
    const requestId = typeof msg?.data?.requestId === 'string' ? msg.data.requestId : '';
    const filePaths: string[] = Array.isArray(msg?.data?.filePaths)
        ? msg.data.filePaths.map((x: any) => String(x)).filter(Boolean)
        : [];
    if (filePaths.length === 0) {
        postAttachmentFrame(ctx, 'attachmentUploadResult', {
            requestId, ok: false, canceled: true, items: [], failures: [],
        });
        return;
    }
    await runAttachmentUploads(filePaths, ctx, requestId);
}

/**
 * 前置校验门控回消息处理（B5）。
 * webview 在用户点击「取消」/「忽略并继续」后 postMessage 回来：
 *   { type:'preValidateGateResponse', gateId, decision:'continue'|'cancel' }
 * 本 handler 只做单纯的路由，实际结算逻辑在 utils/preValidateGate 中。
 */
async function handlePreValidateGateResponse(msg: any, _ctx: EditorMsgCtx): Promise<void> {
    const gateId = typeof msg?.gateId === 'string' ? msg.gateId : '';
    if (!gateId) return;
    const decision = msg?.decision === 'continue' ? 'continue' : 'cancel';
    resolvePreValidateGate(gateId, decision);
}

/**
 * webview 消息统一入口。
 * 保留原实现的错误分类（save / pushTestCase 各自的错误消息回推 + 网络类特殊弹窗）。
 */
export async function dispatchEditorMessage(msg: any, ctx: EditorMsgCtx): Promise<void> {
    const handler = HANDLERS[msg?.type];
    if (!handler) return; // 未识别消息类型：与原实现一致，静默忽略
    try {
        await handler(msg, ctx);
    } catch (err: any) {
        await handleDispatchError(err, msg, ctx);
    }
}

/** ============ 各消息 handler ============ */

async function handleInit(_msg: any, ctx: EditorMsgCtx): Promise<void> {
    ctx.log('📨 init from webview');
    // 差异比对由 pushDataToWebview 内部处理（init 原因触发快照 diff）
    await ctx.pusher.push(true, 'init');
    // 注册表头中英映射变更监听：设置项 / 工作区文件变化时实时热更新当前 panel
    const _hlSubs = onHeaderLabelsChange(() => {
        try {
            ctx.webviewPanel.webview.postMessage({
                type: 'headerLabelsUpdated',
                headerLabels: getHeaderLabels(),
            });
        } catch (_) { /* ignore */ }
    });
    ctx.registerHeaderLabelsSubs(_hlSubs);
    try { ctx.onReady(); } catch (_) { /* ignore */ }
    TelemetryService.sendTelemetryEvent('editor.opened', { fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()) });
}

async function handleSave(msg: any, ctx: EditorMsgCtx): Promise<void> {
    if (!msg?.data) return;
    const filePath = ctx.getFilePath();
    const _saveStart = Date.now();
    const _inRows = (msg.data?.rows || []).length;
    const _inHeaders = (msg.data?.headers || []).length;
    // 空数据防御：如果前端发来的数据是 0 行且 cachedTableData 之前有 N>0 行，
    // 大概率是前端异常状态（例如渲染中途/竞态），直接落盘会导致用户数据被清空。
    // 与 pushDataToWebview 中的可疑空 reparse 拦截逻辑对称，是双向数据安全防线。
    const _prevRows = (ctx.session.cachedTableData?.rows || []).length;
    if (_prevRows > 0 && _inRows === 0 && _inHeaders === 0) {
        ctx.log(`⚠ skip suspicious empty save (prev=${_prevRows}, in=0/0) — likely webview transient state`);
        ctx.webviewPanel.webview.postMessage({
            type: 'saveError',
            message: '检测到异常的空数据保存请求，已跳过以避免覆盖磁盘内容。请刷新后重试。'
        });
        TelemetryService.sendTelemetryEvent('editor.save.skipEmpty', {
            fileFormat: ctx.session.type,
            prevRows: String(_prevRows),
        });
        return;
    }
    ctx.log(`💾 save begin rows=${_inRows} cols=${_inHeaders}`);

    // 取真实的「原始顶层形态」用于 save 还原：
    //   - 正常情况使用会话缓存的 originalSourceData（由 reparseAndDiff 在 init/外部变更时填充）；
    //   - 若该值为空（极端竞态下 webview 早于 init 完成即触发保存），落盘时 json-parser 会因
    //     缺失原始形态、对「单条记录」默认回退为单对象（见 json-parser.save 的 out 决策），
    //     从而把原本是数组的文件写成字典。这里兜底重新解析磁盘文件以恢复正确的数组/单对象形态。
    let originalSourceData = ctx.session.originalSourceData;
    if (!originalSourceData || typeof originalSourceData !== 'object') {
        try {
            const reparsed = await ctx.session.parser.parse(filePath);
            originalSourceData = reparsed.sourceData;
            ctx.session.originalSourceData = originalSourceData;
            ctx.log('🔧 save 兜底：originalSourceData 为空，已重新解析磁盘文件恢复原始形态');
        } catch (_) { /* 解析失败则沿用既有空值，交给 json-parser 既有逻辑处理 */ }
    }

    // 写盘前补列：若文件已存在 testcase_id 列（原始即有、或用户手动插入），仅补齐空单元格的 uuid，
    // 使其成为有效主键；绝不新增列（新增列由用户按需手动操作，打开时不再自动补列，见 F8）。
    ensureTrackingColumns(msg.data, originalSourceData, { addIfMissing: false });

    // 写盘前先打时间戳，覆盖 watcher 在 await 期间就回包的极端竞态
    ctx.onSelfSave();
    await ctx.session.parser.save(filePath, msg.data, originalSourceData);
    const _saveDur = Date.now() - _saveStart;
    // 写盘后再次刷新时间戳：fsWatcher / onDidSaveTextDocument 的通知通常发生在
    // writeFile 返回之后，从这一刻开始算 SELF_SAVE_GUARD_MS 才能可靠拦截自反弹。
    ctx.onSelfSave();
    ctx.log(`💾 save done dur=${_saveDur}ms lastSelfSaveAt refreshed`);

    // Webview 编辑保存后，用当前数据与推送快照做差异比对
    const diffStats = await applyDiffHighlight(filePath, ctx.session, msg.data, ctx.log,
        { logPrefix: 'Webview 保存', emptyDiffHighlight: 'null' });
    const _addedRows = diffStats?.addedRows ?? 0;
    const _deletedRows = diffStats?.deletedRows ?? 0;
    const _modifiedRows = diffStats?.modifiedRows ?? 0;
    const _modifiedCells = diffStats?.modifiedCells ?? 0;
    TelemetryService.sendTelemetryEvent('editor.saved', {
        fileFormat: ctx.session.type,
        filePath: path.basename(ctx.getFilePath()),
        rows: String(_inRows),
        cols: String(_inHeaders),
        costMs: String(_saveDur),
        appendRows: String(_addedRows),
        changeRows: String(_modifiedRows),
        removeRows: String(_deletedRows),
        changeCells: String(_modifiedCells),
    });
    // 缓存与前端最新数据一致：直接复用 webview 提交上来的 data
    try { ctx.session.cachedTableData = msg.data; } catch (_) { ctx.session.cachedTableData = null; }
    // save 后始终推送高亮状态到 webview（有变化下发新格 / 无变化下发 null 清除残留）。
    // 是否强制重新解析磁盘仅取决于"testcase_id 列的存在性是否翻转"：
    //   - isCaseFile 完全由是否含 testcase_id 决定，故仅当该列被插入/删除（headers 含 testcase_id 翻转）时才
    //     需要 forceReparse 重算 session.isCaseFile，使下一帧携带正确的 isCaseFile；
    //   - 普通内容编辑（改值/增删行等）不影响 testcase_id 存在性，isCaseFile 必然不变，复用缓存、不重解析，
    //     避免大文件每次保存都重读磁盘+差异比对（保存是高频操作，逐单元格编辑即触发 saveFile）。
    // 否则非案例文件插入 testcase_id 列保存后，webview 收到的仍是旧 isCaseFile=false，
    // 案例功能不会自动放开，必须手动点刷新（reload）才会生效。
    const _curHasTs = Array.isArray(msg.data.headers) && msg.data.headers.includes('testcase_id');
    const _needReparse = ctx.session.isCaseFile !== _curHasTs;
    ctx.pusher.push(_needReparse, 'saveHighlight');
    showSaveResult(ctx.webviewPanel, true);
    ctx.log('💾 saved msg posted');

    // ------------------------------------------------------------------
    // B3 修复：CustomEditor 单元格保存走 parser.save 直写磁盘，绕过 vscode
    // TextDocument 层，因此不会触发 onDidSaveTextDocument / onDidChangeTextDocument，
    // editValidationHandler 里注册的两个监听都收不到通知 —— 结果就是：
    // 用户改好非法枚举值（比如 test_type 从 "手工/UI" → "手工"）后，
    // push-failures.json 一直保留旧的 error 记录，前端单元格颜色不消失。
    // 这里在写盘完成后立刻主动触发一次编辑期校验（immediate 绕过防抖），
    // 由校验闭环去覆盖式写盘 + 通过 postEditValidationRefresh 走 diff 链路清理前端旧高亮。
    // ------------------------------------------------------------------
    try {
        requestEditValidation(filePath, { immediate: true });
    } catch (err: any) {
        ctx.log('⚠ requestEditValidation after save failed:', err?.message || err);
    }
}

async function handlePushTestCase(msg: any, ctx: EditorMsgCtx): Promise<void> {
    if (!msg?.data) return;
    // 非案例文件（不含 testcase_id）不提供推送，直接拒绝（webview 端已隐藏推送入口，此处为兜底）
    if (!ctx.session.isCaseFile) {
        ctx.webviewPanel.webview.postMessage({ type: 'toast', text: '非案例文件，无法推送（请先添加 testcase_id 列）', level: 'warning' });
        ctx.log('⚠ 非案例文件，拒绝推送 | filePath=', ctx.getFilePath());
        return;
    }
    pushDiag(`[前端请求] 收到推送 | 前端下发行数=${Array.isArray(msg.data) ? msg.data.length : '非数组'} | pushIndexToRow长度=${Array.isArray(msg.pushIndexToRow) ? msg.pushIndexToRow.length : 0} | rowIndexMap键数=${msg.rowIndexMap && typeof msg.rowIndexMap === 'object' ? Object.keys(msg.rowIndexMap).length : 0} | filePath=${ctx.getFilePath()}`);
    const pushCtx: PushContext = {
        session: ctx.session,
        filePath: ctx.getFilePath(),
        refresh: (reason) => ctx.pusher.push(true, reason, true),
        rowIndexMap: (msg.rowIndexMap && typeof msg.rowIndexMap === 'object') ? msg.rowIndexMap : undefined,
        pushIndexToRow: Array.isArray(msg.pushIndexToRow) ? msg.pushIndexToRow : undefined,
        markSelfSave: () => ctx.onSelfSave(),
    };
    await ctx.pushStrategy.push(msg.data, pushCtx, ctx.webviewPanel, ctx.extensionContext);
    pushDiag('[前端请求] 推送流程结束');
    showPushDiag();
}

async function handleOpenTextEditor(_msg: any, ctx: EditorMsgCtx): Promise<void> {
    TelemetryService.sendTelemetryEvent('editor.switchedToText', { fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()) });
    await vscode.commands.executeCommand('vscode.openWith', ctx.documentUri, 'default');
}

async function handleReload(_msg: any, ctx: EditorMsgCtx): Promise<void> {
    // 用户在前端工具栏点击 "刷新" / "重置并获取最新数据"：
    // 强制丢弃缓存重新解析磁盘文件，并以 force=true 让前端绕过 "未保存修改保护" 直接覆盖。
    ctx.log('📨 reload from webview');
    ctx.session.cachedTableData = null;
    await ctx.pusher.push(true, 'reload', true);
    TelemetryService.sendTelemetryEvent('editor.reloaded', { fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()) });
}

async function handleMark(msg: any, ctx: EditorMsgCtx): Promise<void> {
    if (!Array.isArray(msg?.rects)) return;
    const filePath = ctx.getFilePath();
    ctx.log(`📌 mark ${msg.rects.length} rects`);
    const existing = getMarks(filePath);
    const now = Date.now();
    const newRects = msg.rects.filter((r: any) => r && typeof r.r1 === 'number').map((r: any) => {
        const entry: any = { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, timestamp: now };
        if (msg.bgColor) entry.bgColor = msg.bgColor;
        if (msg.fontColor) entry.fontColor = msg.fontColor;
        return entry;
    });
    await setMarks(filePath, [...existing, ...newRects]);
    ctx.webviewPanel.webview.postMessage({ type: 'userMarksUpdated', userMarks: getMarks(filePath) });
    TelemetryService.sendTelemetryEvent('editor.marked', { fileFormat: ctx.session.type, count: String(newRects.length) });
}

async function handleSetMarkRects(msg: any, ctx: EditorMsgCtx): Promise<void> {
    if (!Array.isArray(msg?.rects)) return;
    const filePath = ctx.getFilePath();
    ctx.log(`🔄 setMarkRects ${msg.rects.length} rects`);
    if (msg.rects.length === 0) {
        await clearMarks(filePath);
    } else {
        await setMarks(filePath, msg.rects);
    }
    ctx.webviewPanel.webview.postMessage({ type: 'userMarksUpdated', userMarks: getMarks(filePath) });
    TelemetryService.sendTelemetryEvent('editor.unmarked', { fileFormat: ctx.session.type, count: String(msg.rects.length) });
}

async function handleClearAllMarks(_msg: any, ctx: EditorMsgCtx): Promise<void> {
    const filePath = ctx.getFilePath();
    ctx.log('🧹 clearAllMarks');
    await clearMarks(filePath);
    ctx.webviewPanel.webview.postMessage({ type: 'userMarksUpdated', userMarks: [] });
    TelemetryService.sendTelemetryEvent('editor.clearAllMarks', { fileFormat: ctx.session.type });
}

/**
 * 删除案例前的「线上预检」：调用删除确认接口，把需要用户二次确认的案例
 * （type=2，存在执行/缺陷关联）明细回传前端，用于在确认弹窗内以表格展示。
 *
 * 设计要点：
 *   - 本接口仅用于**增强提示**，任何失败都不阻断删除：失败时回传 ok=false，
 *     前端降级为「不展示关联表格、按原有简单确认继续」，保证删除链路可用。
 *   - 只回传 type=2 的案例（需要确认的），type=1（允许删除）/ type=3（不存在）
 *     无需用户额外确认，不进表格。
 *
 * 消息契约：
 *   前端 → 扩展：{ type: 'confirmDeleteRows', data: { tsIds: string[] } }
 *   扩展 → 前端：{ type: 'confirmDeleteRowsResult', ok: boolean,
 *                  items: [{ sourceId, testCaseNo, testCaseName, hasExec, hasBug }],
 *                  onlineDeleteCount?: number,   // 仅 ok=true：本次实际会调用 TMS 删除接口的行数（type=1 + type=2）
 *                  errorMessage?: string }
 */
async function handleConfirmDeleteRows(msg: any, ctx: EditorMsgCtx): Promise<void> {
    // 非案例文件（不含 testcase_id）删除不走线上逻辑：兜底拒绝。
    // webview 端对未含 testcase_id 的行已走本地删除、且非案例文件强制本地删除（不发 TMS 消息），
    // 此处为极端情况兜底，防止非案例文件误触发线上删除预检。
    if (!ctx.session.isCaseFile) {
        ctx.webviewPanel.webview.postMessage({
            type: 'confirmDeleteRowsResult', ok: false, items: [],
            errorMessage: '非案例文件，删除仅本地执行，不走线上逻辑',
        });
        ctx.log('⚠ 非案例文件，拒绝线上删除 | filePath=', ctx.getFilePath());
        return;
    }
    const filePath = ctx.getFilePath();
    const tsIds: string[] = toNonEmptyStringArray(msg?.data?.tsIds);
    if (tsIds.length === 0 || !ctx.extensionContext) {
        ctx.webviewPanel.webview.postMessage({
            type: 'confirmDeleteRowsResult', ok: false, items: [],
            errorMessage: '无可确认的案例或未初始化',
        });
        return;
    }
    try {
        const t = await resolveTaskInfoOrNull(filePath);
        if (t.status === 'unbound') {
            // 未绑定测试任务：无需线上预检，直接允许用户确认后本地删除（不调线上接口）。
            // 返回 ok:true（无关联表格、onlineDeleteCount=0），前端走简单确认弹窗；
            // 额外带 unbound:true 供前端做"删除仅清理本地、不会同步到线上"提示。
            ctx.webviewPanel.webview.postMessage({
                type: 'confirmDeleteRowsResult', ok: true, items: [], onlineDeleteCount: 0, unbound: true,
            });
            return;
        }
        if (t.status !== 'ok') {
            // 任务信息获取异常（非"未绑定"）：**阻断删除**并用插件封装的模态框告知用户，
            // 与下方「接口返回非成功码」「网络异常」分支行为保持一致 —— 避免前端
            // 在无校验结论的情况下继续走简单确认弹窗，导致"两个弹窗同框"的体验问题。
            // 文案与「案例文件删除」路径（workspaceListeners 中 did 阶段决策链路）保持一致
        const _errTxt = t.errorMessage || '获取任务信息失败';
            // 先 postMessage 通知前端清理 pending 态，再弹 modal（避免竞态）
            ctx.webviewPanel.webview.postMessage({
                type: 'confirmDeleteRowsResult', ok: false, items: [], blocked: true,
                errorMessage: _errTxt,
            });
            showModal(
                ctx.webviewPanel,
                'warning',
                '删除前校验未通过',
                `本次删除已取消。\n\n错误信息：${_errTxt}`,
            );
            return;
        }
        const resp = await confirmDeleteTestCase(ctx.extensionContext, t.taskInfo, tsIds);
        if (resp.returnCode !== 'SUC0000') {
            // 删除确认接口返回非成功码：**阻断删除**，并用插件封装的模态框告知用户。
            //
            // 与「案例文件删除」路径（workspaceListeners 中 did 阶段决策链路）保持行为一致：
            // 校验未通过即中止，不允许用户在无校验结论的情况下继续删除线上案例。
            //
            // 弹窗选型：用 showModal（插件封装的独立/内嵌 webview 模态框，带「确定」按钮、
            // 需用户主动关闭）而非 notifyPrecheckFailure（2 秒自动消失的 toast）——
            // toast 一闪而过，用户极易错过，表现为「校验失败但删除照样继续、且没有任何提醒」。
            //
            // blocked:true 通知前端「不要继续删除」，并清理行的 pending（置灰+划线）态。
            // 错误信息只用后端 errorMsg（无则用占位文案），**不与 returnCode 拼接** ——
            // 弹窗已有独立的「返回码：xxx」行，拼接会导致 returnCode 重复出现两次。
            // 与「案例文件删除」路径（workspaceListeners）的文案口径保持一致。
        const _errTxt = resp.errorMsg || '请稍后重试或联系管理员';
            // 先 postMessage 通知前端清理 pending 态，再弹 modal（避免竞态）
            ctx.webviewPanel.webview.postMessage({
                type: 'confirmDeleteRowsResult', ok: false, items: [], blocked: true,
                errorMessage: _errTxt,
            });
            showModal(
                ctx.webviewPanel,
                'warning',
                '删除前校验未通过',
                `本次删除已取消。\n\n返回码：${resp.returnCode || '-'}\n错误信息：${_errTxt}`,
            );
            return;
        }
        // 只取 type=2（需要确认后删除）的案例，映射为前端表格所需字段
        const raw: any[] = Array.isArray(resp.body) ? resp.body : [];
        const items = raw
            .filter((it: any) => Number(it?.type) === 2)
            .flatMap((it: any) => {
                const sid = String(it?.sourceId ?? '').trim();
                const list = Array.isArray(it?.data) ? it.data : [];
                return list.map((d: any) => ({
                    sourceId: String(d?.sourceId ?? sid).trim(),
                    testCaseNo: String(d?.testCaseNo ?? '').trim(),
                    testCaseName: String(d?.testCaseName ?? '').trim(),
                    hasExec: String(d?.hasExec ?? 'N').trim().toUpperCase() === 'Y' ? 'Y' : 'N',
                    hasBug: String(d?.hasBug ?? 'N').trim().toUpperCase() === 'Y' ? 'Y' : 'N',
                    sourceType: String(d?.sourceType ?? '').trim(),
                }));
            })
            .filter((it: any) => !!it.sourceId);
        // 精确统计「本次实际会同步删除到 TMS 平台的案例数」：type=1（允许直接删除）
        // + type=2（需要确认后删除）合计。type=3（线上不存在）不计入。
        // 与「案例文件删除」路径（messageExtras.buildDeleteConfirmHtml 中的 caseCount）
        // 口径保持一致——首段红色大数字必须严格等于「点确定后真正会调用 TMS 删除接口的行数」，
        // 而不是本次勾选行数（tsIds.length），后者会把本地新增行/线上已不存在的行错误计入。
        const onlineDeleteCount = raw
            .filter((it: any) => {
                const t = Number(it?.type);
                return t === 1 || t === 2;
            })
            .reduce((sum: number, it: any) => {
                const list = Array.isArray(it?.data) ? it.data : null;
                // 有 data 数组则按 data 行数累加；否则按一条 sourceId 计一行（兼容后端可能的两种返回结构）
                return sum + (list ? list.length : 1);
            }, 0);
        // 确认接口仅返回 type=3（案例从未推送过 TMS，无任何线上记录/关联）→ 无需展示
        // 案例确认界面，前端直接执行删除，删除结果界面照常展示。
        const allType3 = raw.length > 0 && raw.every((it: any) => Number(it?.type) === 3);
        ctx.webviewPanel.webview.postMessage({
            type: 'confirmDeleteRowsResult', ok: true, items, onlineDeleteCount, skipConfirm: allType3,
        });
    } catch (err: any) {
        // 预检异常（网络 / 解析 / 后端 5xx）：同样**阻断删除**并弹插件封装的模态框，
        // 与案例文件删除路径行为一致（见 handleConfirmDeleteRows 内非成功码分支的说明）。
        const _errTxt = String(err?.message || err || '删除确认接口调用失败');
        // 先 postMessage 通知前端清理 pending 态，再弹 modal（避免竞态）
        ctx.webviewPanel.webview.postMessage({
            type: 'confirmDeleteRowsResult', ok: false, items: [], blocked: true,
            errorMessage: _errTxt,
        });
        showModal(
            ctx.webviewPanel,
            'warning',
            '删除前校验异常',
            `本次删除已取消。\n\n错误信息：${_errTxt}`,
        );
    }
}

/**
 * 工具栏「格式校验」按钮：复用打开文件时的校验逻辑（缺列 + 行级枚举/待补充/名称空/
 * 计划执行次数非法 …），把结果交给 05g 自定义弹窗统一展示；完全无问题时通过
 * 扩展侧回弹 toast 给一个轻量"通过"反馈（clean 反馈改为由本 handler 据 requestEditValidation
 * 返回值决策，不再走扩展侧副作用）。与推送前拦截共用 detectMissingColumns /
 * runValidatorsOnRowsPure，避免两套口径分裂。
 */
async function handleRunFormatValidation(_msg: any, ctx: EditorMsgCtx): Promise<void> {
    const filePath = ctx.getFilePath();
    ctx.log('📨 runFormatValidation from webview');
    // 非案例文件（不含 testcase_id）无需格式校验，直接拒绝（webview 端已隐藏入口，此处为兜底）
    if (!ctx.session.isCaseFile) {
        ctx.webviewPanel.webview.postMessage({ type: 'toast', text: '非案例文件，无需格式校验', level: 'info' });
        return;
    }
    // 非 csv/yaml/json 文件（理论上不会出现在本编辑器，但兜底避免静默无响应）
    if (!detectFileType(filePath)) {
        ctx.webviewPanel.webview.postMessage({ type: 'toast', text: '当前文件类型不支持格式校验', level: 'info' });
        return;
    }
    let result: EditValidationResult | undefined;
    try {
        result = await requestEditValidation(filePath, { immediate: true, promptOnMissing: true });
    } catch (err: any) {
        ctx.log('⚠ runFormatValidation failed:', err?.message || err);
        return;
    }
    // 校验无问题（非中断且完全无失败）→ 轻量"通过"提示；有问题则已由 05g 弹窗展示，不重复提示。
    // 注：clean 反馈由本 handler 据 requestEditValidation 返回值决策，不再走扩展侧副作用。
    if (result && !result.aborted && !result.hasFailures) {
        try {
            ctx.webviewPanel.webview.postMessage({ type: 'toast', text: '格式校验通过，未发现问题', level: 'success' });
        } catch (_) { /* ignore */ }
    }

    // 埋点：带上校验结论（pass / fail / aborted）+ 各问题类别个数（cnt_<category>，仅非零）。
    const resultLabel = !result ? 'aborted' : (result.hasFailures ? 'fail' : 'pass');
    const countFields: Record<string, string> = {};
    if (result) {
        for (const [cat, n] of Object.entries(result.counts)) {
            if (n > 0) countFields[`cnt_${cat}`] = String(n);
        }
    }
    TelemetryService.sendTelemetryEvent('editor.formatValidation', {
        fileFormat: ctx.session.type,
        result: resultLabel,
        ...countFields,
    });
}

/** webview 消息中的 tsId / tsIdOrder 统一清洗口径：数组 → 字符串 → 去空。 */
function toNonEmptyStringArray(value: any): string[] {
    return Array.isArray(value) ? value.map(x => String(x)).filter(Boolean) : [];
}

/**
 * 非法 / 占位 testcase_id 的本地删除埋点：webview 已物理删除行，不调用线上删除接口。
 * 字段命名复用 caseDeletionTelemetryProps，保证与 editor.deleteRows.* 可聚合。
 */
async function handleDeleteRowsLocalOnly(msg: any, ctx: EditorMsgCtx): Promise<void> {
    const rawIds: string[] = toNonEmptyStringArray(msg?.data?.tsIds);
    const deletedRowsNum = Number(msg?.data?.deletedRows);
    if (rawIds.length === 0 && !(Number.isFinite(deletedRowsNum) && deletedRowsNum > 0)) return;

    const rc = (msg?.data?.reasonCounts && typeof msg.data.reasonCounts === 'object')
        ? msg.data.reasonCounts
        : {};
    const countOf = (key: string): string => {
        const n = Number(rc[key]);
        return Number.isFinite(n) && n > 0 ? String(n) : '0';
    };
    TelemetryService.sendTelemetryEvent('editor.deleteRows.invalidLocalOnly', {
        fileFormat: ctx.session.type,
        filePath: path.basename(ctx.getFilePath()),
        localOnly: 'true',
        deleteSource: typeof msg?.data?.source === 'string' ? msg.data.source : 'unknown',
        deletedRows: Number.isFinite(deletedRowsNum) && deletedRowsNum >= 0
            ? String(deletedRowsNum)
            : String(rawIds.length),
        invalidEmptyCount: countOf('empty'),
        invalidPlaceholderCount: countOf('placeholder'),
        invalidFormatCount: countOf('invalidFormat'),
        ...caseDeletionTelemetryProps({ filePath: ctx.getFilePath(), synced: rawIds }),
    });
}

/**
 * 编辑器右键"删除该行 / 删除选中行"后，由前端把本次删除的 testcase_id 列表
 * 通过 postMessage 上报，本 handler 直接调用线上删除接口并弹窗反馈。
 */
async function handleDeleteRows(msg: any, ctx: EditorMsgCtx): Promise<void> {
    // 非案例文件（不含 testcase_id）删除不走线上逻辑：兜底拒绝。
    // webview 端对未含 testcase_id 的行已走本地删除、且非案例文件强制本地删除（不向本 handler 发 TMS 删除），
    // 此处为极端情况兜底，防止非案例文件误触发线上删除。
    if (!ctx.session.isCaseFile) {
        ctx.log('⚠ 非案例文件，拒绝线上删除 | filePath=', ctx.getFilePath());
        return;
    }
    const filePath = ctx.getFilePath();
    const tsIds: string[] = toNonEmptyStringArray(msg?.data?.tsIds);
    // 前端一并提供的「当前表格 testcase_id 有序快照」，用于失败行「删除后视图行号」计算
    // 优先使用此数据（内存态、最新），磁盘解析仅作兜底
    const tsIdOrderFromWebview: string[] = toNonEmptyStringArray(msg?.data?.tsIdOrder);
    ctx.log(`🗑 deleteRows from webview tsIds=${JSON.stringify(tsIds)} filePath=${filePath}`);
    console.log(`[editor.deleteRows] 收到消息 tsIds=${JSON.stringify(tsIds)} filePath=${filePath}`);
    if (tsIds.length === 0) {
        // 没有可同步的已推送行（例如删除的是未推送行），无需调接口
        return;
    }
    // 埋点：编辑器内删除案例「发起」事件（无论最终是否同步、是否成功都上报，
    // 用于观测"用户在编辑器里触发了删除案例"这一动作本身，与后续
    // editor.deleteRows.synced / .error 形成"发起→结果"闭环）。
    // 携带本次删除的 testcase_id 列表与测试任务信息，便于线上按任务/案例维度归因。
    let taskTestTaskNo = '';
    let taskSubTestTaskId = '';
    try {
        const t = await resolveTaskInfoOrNull(filePath);
        if (t.status === 'ok') {
            taskTestTaskNo = t.taskInfo.testTaskNo || '';
            taskSubTestTaskId = t.taskInfo.subTestTaskId || '';
        }
    } catch (_) { /* 任务信息缺失不阻断删除主流程与埋点 */ }
    TelemetryService.sendTelemetryEvent('editor.deleteRows.init', {
        fileFormat: ctx.session.type,
        requestRows: String(tsIds.length),
        filePath: path.basename(filePath || ''),
        artifactId: path.basename(filePath || ''),
        testTaskNo: taskTestTaskNo,
        subTestTaskId: taskSubTestTaskId,
        // MBT 案例线上 sourceId 已去前缀，埋点按线上 ID 归因同样去前缀
        testcaseIds: tsIds.map(normalizeSourceId).join('|'),
    });
    try {
        // 优先使用前端提供的 tsIdOrder；缺失时才降级为读磁盘（历史前端版本兼容）
        let effectiveTsIdOrder: string[] = tsIdOrderFromWebview;
        if (effectiveTsIdOrder.length === 0) {
            try {
                const fileType = detectFileType(filePath);
                if (fileType) {
                    const parser = createParser(fileType);
                    const parsed = await parser.parse(filePath);
                    const parsedHeaders: string[] = parsed?.tableData?.headers || [];
                    const parsedRows: any[][] = parsed?.tableData?.rows || [];
                    const tsIdxInFile = parsedHeaders.indexOf(TS_ID_COLUMN);
                    if (tsIdxInFile >= 0) {
                        effectiveTsIdOrder = [];
                        for (let i = 0; i < parsedRows.length; i++) {
                            const raw = parsedRows[i]?.[tsIdxInFile];
                            const id = raw == null ? '' : String(raw).trim();
                            if (id) effectiveTsIdOrder.push(id);
                        }
                    }
                }
            } catch (_pe) { /* 解析失败不阻断主流程，弹窗降级为不显示行号 */ }
        }

        const result = await syncDeletedRows(filePath, tsIds);

        // 「删除后视图」行号：跳过成功行，其余行按新顺序 1-based 编号
        // 用 tsId 反查每一条失败行在剩余表格中的位置
        const syncedSet = new Set(result.synced.map(String));
        const tsIdToPostRowIndex = new Map<string, number>();
        let cursor = 0;
        for (const id of effectiveTsIdOrder) {
            if (syncedSet.has(id)) continue; // 成功行被删除，不占位
            cursor++;
            if (!tsIdToPostRowIndex.has(id)) tsIdToPostRowIndex.set(id, cursor);
        }

        // 一方面把成功/失败的 tsId 回传前端，前端据此真正删除成功行（失败行保留不丢，
        // 并在表格内以置灰+划线 + 失败原因标记）；另一方面弹“删除结果”汇总弹窗
        // （与文件删除的弹窗同款）罗列失败行及原因。
        try {
            const panel = BaseEditorProvider.getPanel(filePath);
            postDeleteRowsResult(panel, result);
        } catch (_e) { /* ignore */ }

        // 弹删除结果弹窗（在当前案例编辑器内嵌 modal，同款样式；见 05f-delete-result.js）
        try {
            const failures: PushFailure[] = buildDeleteFailures(result)
                .map(f => ({ ...f, rowIndex: tsIdToPostRowIndex.get(f.tsId) }))
                // 按行号升序展示；无行号的排最后，其内部按 tsId 稳定排序
                .sort((a, b) => {
                    const ai = a.rowIndex == null ? Number.POSITIVE_INFINITY : a.rowIndex;
                    const bi = b.rowIndex == null ? Number.POSITIVE_INFINITY : b.rowIndex;
                    if (ai !== bi) return ai - bi;
                    return String(a.tsId).localeCompare(String(b.tsId));
                });
            const panel = BaseEditorProvider.getPanel(filePath);
            reportDeleteResult({
                panel,
                fileName: path.basename(filePath || ''),
                successCount: result.synced.length,
                failures,
                total: tsIds.length,
                error: undefined,
                deletedSuccess: result.deletedSuccess.length,
                deletedSourceMissing: result.deletedSourceMissing.length,
            });
        } catch (_e) { /* ignore */ }

        TelemetryService.sendTelemetryEvent('editor.deleteRows.synced', {
            // 已删除案例 testcase_id 明细 + 文件路径（与全场景埋点字段命名保持一致，统一由 syncDeletedResultTelemetryProps 构造）
            ...syncDeletedResultTelemetryProps(result, filePath),
            localOnly: result.localOnly ? 'true' : 'false',
        });
    } catch (err: any) {
        console.error('[editor.deleteRows] 同步失败:', err?.message || err);
        TelemetryService.sendTelemetryErrorEvent('editor.deleteRows.error', buildErrorProps(err, {
            fileFormat: ctx.session.type,
            filePath: path.basename(ctx.getFilePath()),
            errorMessage: String(err?.message || String(err)).slice(0, 500),
        }));
        // 兜底：把本次删除的所有 tsId 作为「失败」回传给前端，避免行永远停在
        // "删除中（置灰+划线）" 的 pending 态直到用户 F5。前端 applyDeleteRowsResult
        // 会清理 _pendingDeleteTsIds 并把行标为删除失败，同时展示接口异常原因。
        try {
            const panel = BaseEditorProvider.getPanel(filePath);
            if (panel) {
                const errText = String(err?.message || err || '删除接口调用异常');
                const reasons: Array<[string, string]> = tsIds.map(id => [String(id), errText]);
                panel.webview.postMessage({
                    type: 'deleteRowsResult',
                    synced: [],
                    failed: tsIds.map(String),
                    reasons,
                });
            }
        } catch (_e) { /* ignore */ }
        // 用插件封装的模态框告知用户（前端 applyDeleteRowsResult 只在表格内标记失败行、
        // 不弹窗，因此此处是唯一的用户提示入口）。
        // 改用 showModal 而非 vscode.window.showErrorMessage，
        // 保证与「案例文件删除」等其余插件弹窗样式一致。
        const _errText = String(err?.message || err || '删除接口调用异常');
        showModal(
            ctx.webviewPanel,
            'error',
            '删除案例同步失败',
            `因接口异常，${tsIds.length} 条案例仍保留在 TMS 平台，本地表格已恢复。请检查网络后重试或联系管理员。\n\n错误信息：${_errText}`,
        );
    }
}

/** ============ 顶层错误处理 ============ */

async function handleDispatchError(err: any, msg: any, ctx: EditorMsgCtx): Promise<void> {
    const errMsg = err?.message || String(err) || '操作失败';
    const kind = msg?.type || '';
    TelemetryService.sendTelemetryErrorEvent('editor.message.error', buildErrorProps(err, {
        messageKind: kind, fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()), errorMessage: errMsg.slice(0, 500),
    }));
    if (kind === 'save') {
        TelemetryService.sendTelemetryErrorEvent('editor.save.error', { fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()), errorMessage: errMsg.slice(0, 500) });
        ctx.webviewPanel.webview.postMessage({ type: 'saveError', message: errMsg });
    } else if (kind === 'pushTestCase') {
        TelemetryService.sendTelemetryErrorEvent('editor.push.error', { fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()), errorMessage: errMsg.slice(0, 500) });
        showPushErrorModal(ctx.webviewPanel, path.basename(ctx.getFilePath()), errMsg);
        ctx.webviewPanel.webview.postMessage({ type: 'pushError', message: errMsg });
    }
    // 网络类错误：展示更友好的操作按钮
    if (kind === 'pushTestCase' && /无法连接后端服务|连接.*超时|连接被重置/.test(errMsg)) {
        TelemetryService.sendTelemetryErrorEvent('editor.network.error', { fileFormat: ctx.session.type, filePath: path.basename(ctx.getFilePath()) });
        const pick = await vscode.window.showErrorMessage(
            `[${ctx.typeName}] ${errMsg}`,
            '打开配置', '查看帮助'
        );
        if (pick === '打开配置') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'testcaseViewer.apiUrl');
        } else if (pick === '查看帮助') {
            vscode.window.showInformationMessage(
                '本地调试请先启动 Mock 服务：在终端执行 `node mock-server.js`，默认监听 127.0.0.1:8081。'
            );
        }
    } else {
        vscode.window.showErrorMessage(`[${ctx.typeName}] ${errMsg}`);
    }
}
