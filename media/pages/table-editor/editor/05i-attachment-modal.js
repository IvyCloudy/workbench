/* =============================================================================
 * 05i-attachment-modal.js
 * F13 · 案例附件管理弹窗
 * -----------------------------------------------------------------------------
 * 入口：附件列单元格「管理」按钮 / 双击附件单元格。
 * 上传：用户手动选择文件 → 扩展端逐文件上传 → 成功后写入当前案例行的附件字段。
 * 失败：不写入案例，保留在列表中可重试；删除仅移除案例记录，不调用服务端删除。
 * ============================================================================= */

function _attachmentState() {
    if (!S._attachmentModal) {
        S._attachmentModal = {
            ri: -1, ci: -1,
            items: [], failures: [],
            requestId: '', uploading: false, timer: null,
            progressCurrent: 0, progressTotal: 0, progressName: '',
        };
    }
    return S._attachmentModal;
}

function openAttachmentModal(ri, ci) {
    if (!S.isCaseFile) {
        if (typeof showToast === 'function') showToast('仅案例文件支持附件上传', 'error');
        return;
    }
    var st = _attachmentState();
    st.ri = ri;
    st.ci = ci;
    st.items = parseAttachmentRecordsForUi(S.data.rows[ri] && S.data.rows[ri][ci]);
    st.failures = [];
    st.requestId = '';
    st.uploading = false;
    st.progressCurrent = 0;
    st.progressTotal = 0;
    st.progressName = '';
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    renderAttachmentModal();
    var modal = document.getElementById('attachmentModal');
    if (modal) modal.classList.add('show');
}

function closeAttachmentModal() {
    var modal = document.getElementById('attachmentModal');
    if (modal) modal.classList.remove('show');
}

function _attachmentCaseName(ri) {
    var headers = (S.data && S.data.headers) || [];
    var row = (S.data && S.data.rows && S.data.rows[ri]) || [];
    var ci = headers.indexOf('name');
    if (ci < 0) ci = headers.indexOf('名称');
    return ci >= 0 && row[ci] != null ? String(row[ci]) : '';
}

function renderAttachmentModal() {
    var st = _attachmentState();
    var title = document.getElementById('attachmentModalTitle');
    if (title) {
        var name = _attachmentCaseName(st.ri);
        title.textContent = '附件管理 - 第 ' + (st.ri + 1) + ' 行' + (name ? ' - ' + name : '');
    }
    var list = document.getElementById('attachmentList');
    if (!list) return;

    var html = '';
    if (!st.items.length && !st.failures.length) {
        html = '<div class="xs-attachment-empty">暂无附件，点击「选择文件」上传</div>';
    }
    st.items.forEach(function (item, idx) {
        html += '<div class="xs-attachment-item">'
            + '<span class="xs-attachment-name">' + escapeHtml(String(item.displayName || item.fileName || '未命名附件')) + '</span>'
            + '<span class="xs-attachment-size">' + escapeHtml(String(item.fileSize || '')) + ' B</span>'
            + '<span class="xs-attachment-status ok">已上传</span>'
            + '<button type="button" class="xs-btn xs-attach-mini" data-attach-action="remove-item" data-attach-idx="' + idx + '">删除</button>'
            + '</div>';
    });
    st.failures.forEach(function (failure, idx) {
        html += '<div class="xs-attachment-item failed">'
            + '<span class="xs-attachment-name">' + escapeHtml(String(failure.fileName || '未知文件')) + '</span>'
            + '<span class="xs-attachment-msg">' + escapeHtml(String(failure.message || '上传失败')) + '</span>'
            + '<span class="xs-attachment-status err">未写入</span>'
            + '<button type="button" class="xs-btn xs-attach-mini" data-attach-action="retry" data-attach-idx="' + idx + '">重试</button>'
            + '<button type="button" class="xs-btn xs-attach-mini" data-attach-action="remove-failure" data-attach-idx="' + idx + '">移除</button>'
            + '</div>';
    });
    list.innerHTML = html;

    var summary = document.getElementById('attachmentSummary');
    if (summary) {
        summary.textContent = '已上传 ' + st.items.length + ' 个，失败 ' + st.failures.length + ' 个';
    }
    _renderAttachmentProgress();
}

function _renderAttachmentProgress() {
    var st = _attachmentState();
    var box = document.getElementById('attachmentProgress');
    var choose = document.getElementById('attachmentChooseBtn');
    var closeBtn = document.getElementById('attachmentModalClose');
    var doneBtn = document.getElementById('attachmentModalDone');
    if (choose) choose.disabled = !!st.uploading;
    // 上传期间禁止关闭：避免重开弹窗重置 requestId，导致成功结果无法写回案例。
    if (closeBtn) closeBtn.disabled = !!st.uploading;
    if (doneBtn) doneBtn.disabled = !!st.uploading;
    if (!box) return;
    if (!st.uploading || !st.progressTotal) {
        box.style.display = 'none';
        box.textContent = '';
        return;
    }
    box.style.display = 'block';
    box.textContent = '上传中：' + st.progressCurrent + ' / ' + st.progressTotal
        + (st.progressName ? '  ' + st.progressName : '');
}

function _writeAttachmentsToCell(records) {
    var st = _attachmentState();
    var row = S.data.rows[st.ri];
    if (!row) return;
    // 统一存 JSON 字符串：YAML/JSON 解析器会按原始字段类型还原成对象数组，CSV 直接落 JSON 文本。
    // 直接写对象数组会被部分保存路径 String() 成 "[object Object]"。
    row[st.ci] = JSON.stringify(records);
    // HighlightModel.touchModified 的第一参数是全局 S，不是行号。
    if (typeof HighlightModel !== 'undefined' && HighlightModel && typeof HighlightModel.touchModified === 'function') {
        HighlightModel.touchModified(S, st.ri, st.ci);
    } else if (S.mods && typeof S.mods.add === 'function') {
        S.mods.add(st.ri + ',' + st.ci);
    }
    if (typeof saveFile === 'function') saveFile();
    if (typeof patchCell === 'function') patchCell(st.ri, st.ci);
}

/** filePaths 为空时走扩展端文件选择框；非空时用于失败项重试。 */
function requestAttachmentUpload(filePaths) {
    var st = _attachmentState();
    if (st.uploading) {
        if (typeof showToast === 'function') showToast('附件正在上传中，请稍候', 'info');
        return;
    }
    if (!S.vscode) {
        if (typeof showToast === 'function') showToast('上传通道尚未就绪', 'error');
        return;
    }
    st.requestId = 'attachment-' + Date.now() + '-' + Math.floor(Math.random() * 100000);
    st.uploading = true;
    st.progressCurrent = 0;
    st.progressTotal = Array.isArray(filePaths) ? filePaths.length : 0;
    st.progressName = '';
    renderAttachmentModal();

    if (Array.isArray(filePaths) && filePaths.length > 0) {
        S.vscode.postMessage({
            type: 'uploadAttachmentFiles',
            data: { requestId: st.requestId, filePaths: filePaths },
        });
    } else {
        S.vscode.postMessage({
            type: 'chooseAttachmentFiles',
            data: { requestId: st.requestId },
        });
    }

    st.timer = setTimeout(function () {
        if (st.requestId && st.uploading) {
            st.uploading = false;
            st.requestId = '';
            renderAttachmentModal();
            if (typeof showToast === 'function') showToast('附件上传超时，请重试', 'error');
        }
    }, 120000);
}

function onAttachmentUploadProgress(m) {
    var st = _attachmentState();
    if (!st.uploading || (m.requestId && st.requestId && m.requestId !== st.requestId)) return;
    st.progressCurrent = Number(m.current) || st.progressCurrent;
    st.progressTotal = Number(m.total) || st.progressTotal;
    st.progressName = String(m.fileName || '');
    _renderAttachmentProgress();
}

function onAttachmentUploadResult(m) {
    var st = _attachmentState();
    if (!st.uploading || (m.requestId && st.requestId && m.requestId !== st.requestId)) return;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.uploading = false;
    st.requestId = '';

    if (m.canceled) {
        renderAttachmentModal();
        return;
    }

    var items = Array.isArray(m.items) ? m.items : [];
    var failures = Array.isArray(m.failures) ? m.failures : [];
    var writeFailed = false;
    try {
        if (items.length > 0) {
            var current = parseAttachmentRecordsForUi(S.data.rows[st.ri] && S.data.rows[st.ci]);
            var next = current.concat(items);
            _writeAttachmentsToCell(next);
            st.items = next;
        }
        if (failures.length > 0) st.failures = st.failures.concat(failures);
    } catch (err) {
        writeFailed = true;
        console.error('[attachment] 附件写入案例失败', err);
    }
    renderAttachmentModal();

    if (typeof showToast === 'function') {
        if (writeFailed) showToast('附件已上传但写入案例失败，请重试', 'error');
        else if (items.length > 0 && failures.length === 0) showToast('附件上传成功，已写入案例', 'success');
        else if (items.length > 0) showToast('部分附件上传成功，失败项可重试', 'info');
        else showToast('附件上传失败，请检查失败原因', 'error');
    }
}

(function () {
    var modal = document.getElementById('attachmentModal');
    if (!modal) return;
    var closeBtn = document.getElementById('attachmentModalClose');
    var doneBtn = document.getElementById('attachmentModalDone');
    var chooseBtn = document.getElementById('attachmentChooseBtn');
    var list = document.getElementById('attachmentList');
    if (closeBtn) closeBtn.addEventListener('click', closeAttachmentModal);
    if (doneBtn) doneBtn.addEventListener('click', closeAttachmentModal);
    if (chooseBtn) chooseBtn.addEventListener('click', function () { requestAttachmentUpload(); });
    if (list) {
        list.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest && e.target.closest('[data-attach-action]');
            if (!btn) return;
            var action = btn.getAttribute('data-attach-action');
            var idx = parseInt(btn.getAttribute('data-attach-idx'), 10);
            var st = _attachmentState();
            if (isNaN(idx)) return;
            if (action === 'remove-item') {
                var records = parseAttachmentRecordsForUi(S.data.rows[st.ri] && S.data.rows[st.ci]);
                if (idx >= 0 && idx < records.length) {
                    records.splice(idx, 1);
                    _writeAttachmentsToCell(records);
                    st.items = records;
                }
                renderAttachmentModal();
            } else if (action === 'remove-failure') {
                st.failures.splice(idx, 1);
                renderAttachmentModal();
            } else if (action === 'retry') {
                var failure = st.failures[idx];
                if (!failure || !failure.filePath) {
                    if (typeof showToast === 'function') showToast('缺少原文件路径，请重新选择文件', 'error');
                    return;
                }
                st.failures.splice(idx, 1);
                renderAttachmentModal();
                requestAttachmentUpload([failure.filePath]);
            }
        });
    }
})();
