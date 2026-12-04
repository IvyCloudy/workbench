/**
 * F13 · 编辑器附件上传消息链路测试
 */
import { describe, it, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    uploadAttachmentFile: vi.fn(),
    sendTelemetryEvent: vi.fn(),
    sendTelemetryErrorEvent: vi.fn(),
}));

vi.mock('../services/http', async () => {
    const actual = await vi.importActual<typeof import('../services/http')>('../services/http');
    return {
        ...actual,
        confirmDeleteTestCase: vi.fn(),
        uploadAttachmentFile: mocks.uploadAttachmentFile,
    };
});

vi.mock('../utils/telemetry', async () => {
    const actual = await vi.importActual<typeof import('../utils/telemetry')>('../utils/telemetry');
    return {
        ...actual,
        TelemetryService: {
            sendTelemetryEvent: mocks.sendTelemetryEvent,
            sendTelemetryErrorEvent: mocks.sendTelemetryErrorEvent,
        },
    };
});

import { dispatchEditorMessage } from '../handlers/editorMessageHandlers';

const RECORD = { fileName: 'a.png', fileKey: 'K+/=', fileSize: '40811' };

function makeCtx() {
    const posted: any[] = [];
    return {
        posted,
        ctx: {
            session: {},
            getFilePath: () => '/tmp/cases/case.yaml',
            webviewPanel: { webview: { postMessage: (msg: any) => posted.push(msg) } },
            log: () => {},
        } as any,
    };
}

describe('F13 · 附件上传消息处理', () => {
    it('逐文件上传并回传成功项与进度', async () => {
        mocks.uploadAttachmentFile.mockReset();
        mocks.uploadAttachmentFile.mockResolvedValueOnce(RECORD);
        const { ctx, posted } = makeCtx();

        await dispatchEditorMessage({
            type: 'uploadAttachmentFiles',
            data: { requestId: 'req-1', filePaths: ['/tmp/a.png'] },
        }, ctx);

        expect(mocks.uploadAttachmentFile).toHaveBeenCalledWith('/tmp/a.png');
        expect(posted.filter(m => m.type === 'attachmentUploadProgress').length).toBeGreaterThan(0);
        const result = posted.find(m => m.type === 'attachmentUploadResult');
        expect(result).toBeDefined();
        expect(result.ok).toBe(true);
        expect(result.canceled).toBe(false);
        expect(result.items).toEqual([{ ...RECORD, displayName: 'a.png' }]);
        expect(result.failures).toEqual([]);
    });

    it('单个文件失败不影响其它文件，失败原因随终包回传', async () => {
        mocks.uploadAttachmentFile.mockReset();
        mocks.uploadAttachmentFile
            .mockResolvedValueOnce(RECORD)
            .mockRejectedValueOnce(new Error('附件上传失败：网络异常'));
        const { ctx, posted } = makeCtx();

        await dispatchEditorMessage({
            type: 'uploadAttachmentFiles',
            data: { requestId: 'req-2', filePaths: ['/tmp/ok.png', '/tmp/bad.png'] },
        }, ctx);

        const result = posted.find(m => m.type === 'attachmentUploadResult');
        expect(result).toBeDefined();
        expect(result.ok).toBe(false);
        expect(result.items).toEqual([{ ...RECORD, displayName: 'ok.png' }]);
        expect(result.failures).toHaveLength(1);
        expect(result.failures[0].filePath).toBe('/tmp/bad.png');
        expect(result.failures[0].message).toMatch(/网络异常/);
    });

    it('禁止类型在本地拦截，不调用上传接口', async () => {
        mocks.uploadAttachmentFile.mockReset();
        const { ctx, posted } = makeCtx();

        await dispatchEditorMessage({
            type: 'uploadAttachmentFiles',
            data: { requestId: 'req-3', filePaths: ['/tmp/a.php'] },
        }, ctx);

        expect(mocks.uploadAttachmentFile).not.toHaveBeenCalled();
        const result = posted.find(m => m.type === 'attachmentUploadResult');
        expect(result.items).toEqual([]);
        expect(result.failures[0].message).toMatch(/不允许上传/);
    });
});
