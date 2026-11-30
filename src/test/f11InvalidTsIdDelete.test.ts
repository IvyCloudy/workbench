/**
 * F11 · 非法 testcase_id 本地删除与埋点
 * ----------------------------------------------------------------------------
 * 覆盖占位 / 非法 testcase_id 行只做本地删除，不进入线上删除确认与请求，
 * 并验证扩展端上报文件、删除行数、testcase_id 明细与原因分布。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { dispatchEditorMessage } from '../handlers/editorMessageHandlers';
import { TelemetryService } from '../utils/telemetry';

vi.mock('../utils/telemetry', () => ({
    TelemetryService: {
        sendTelemetryEvent: vi.fn(),
        sendTelemetryErrorEvent: vi.fn(),
    },
}));

const VALID_ID = '123e4567-e89b-12d3-a456-426614174000';

function createRowOpsContext() {
    const messages: any[] = [];
    const confirmCalls: string[][] = [];
    const context: any = {
        console,
        S: {
            data: { headers: ['testcase_id', 'name'], rows: [] as any[][] },
            isCaseFile: true,
            sel: new Set<number>(),
            cellSel: null,
            rowHeights: {},
            _rowExpanded: new Set<number>(),
            vscode: { postMessage: (msg: any) => messages.push(msg) },
        },
        pushHistory: () => {},
        getDetailTables: () => [],
        saveFile: () => {},
        renderTable: () => {},
        _detectTcMaskKind: (value: any) => /mask/.test(String(value)) ? 'mask' : '',
        isMbtTestcaseIdValue: (value: any) => /^MBT[0-9a-z]{32}$/.test(String(value).trim()),
    };
    const source = readFileSync(
        resolve(process.cwd(), 'media/pages/table-editor/editor/03d-row-ops.js'),
        'utf8',
    );
    vm.runInNewContext(source, context);
    // 源文件内的函数声明会在求值阶段覆盖同名 stub，需在求值后注入依赖替身。
    context._shiftRowIdxHighlights = () => {};
    context.requestDeleteConfirm = (tsIds: string[], onConfirm: () => void) => {
        confirmCalls.push(tsIds);
        onConfirm();
    };
    return { context, messages, confirmCalls };
}

describe('F11 · 非法 testcase_id 仅本地删除', () => {
    it('占位 TESTCASE_ID 行直接删除，不触发线上确认或删除请求，但上报本地删除埋点', () => {
        const { context, messages, confirmCalls } = createRowOpsContext();
        context.S.data.rows = [
            ['TESTCASE_ID', '占位 1'],
            ['TESTCASE_ID', '占位 2'],
        ];

        context.deleteRow(0);

        expect(context.S.data.rows).toEqual([['TESTCASE_ID', '占位 2']]);
        expect(confirmCalls).toHaveLength(0);
        expect(messages.some(m => m.type === 'deleteRows' || m.type === 'confirmDeleteRows')).toBe(false);
        expect(context.S._pendingDeleteTsIds).toBeUndefined();
        const report = messages.find(m => m.type === 'deleteRowsLocalOnly');
        expect(report).toBeDefined();
        expect(report.data.tsIds).toEqual(['TESTCASE_ID']);
        expect(report.data.deletedRows).toBe(1);
        expect(report.data.source).toBe('row');
        expect(report.data.reasonCounts).toEqual({ empty: 0, placeholder: 1, invalidFormat: 0 });
    });

    it('混合选择时非法 ID 本地删除，合法 ID 才进入线上删除链路', () => {
        const { context, messages, confirmCalls } = createRowOpsContext();
        context.S.data.rows = [
            ['TESTCASE_ID', '占位行'],
            [VALID_ID, '已推送行'],
        ];
        context.S.sel = new Set([0, 1]);

        context.deleteSelectedRows();

        expect(context.S.data.rows).toEqual([[VALID_ID, '已推送行']]);
        expect(confirmCalls).toEqual([[VALID_ID]]);
        const deleteMsg = messages.find(m => m.type === 'deleteRows');
        expect(deleteMsg).toBeDefined();
        expect(deleteMsg.data.tsIds).toEqual([VALID_ID]);
        const report = messages.find(m => m.type === 'deleteRowsLocalOnly');
        expect(report).toBeDefined();
        expect(report.data.tsIds).toEqual(['TESTCASE_ID']);
        expect(report.data.deletedRows).toBe(1);
        expect(report.data.source).toBe('selection');
        expect(context.S._pendingDeleteTsIds.has(VALID_ID)).toBe(true);
        expect(context.S._pendingDeleteTsIds.has('TESTCASE_ID')).toBe(false);
    });

    it('本地删除埋点区分空值 / 占位 / 非法格式并统计删除行数', () => {
        const { context, messages } = createRowOpsContext();
        context.S.data.rows = [
            ['', '空值行'],
            ['bad-id', '非法格式行'],
            ['TESTCASE_ID', '占位行'],
        ];
        context.S.sel = new Set([0, 1, 2]);

        context.deleteSelectedRows();

        const report = messages.find(m => m.type === 'deleteRowsLocalOnly');
        expect(report).toBeDefined();
        expect(report.data.deletedRows).toBe(3);
        expect(report.data.tsIds).toEqual(['TESTCASE_ID', 'bad-id']);
        expect(report.data.reasonCounts).toEqual({ empty: 1, placeholder: 1, invalidFormat: 1 });
    });

    it('合法格式（含掩码与 MBT）不被误判为仅本地删除', () => {
        const { context } = createRowOpsContext();
        expect(context._isLocalOnlyDeleteTsId(VALID_ID)).toBe(false);
        expect(context._isLocalOnlyDeleteTsId('tcmask')).toBe(false);
        expect(context._isLocalOnlyDeleteTsId(`MBT${'a'.repeat(32)}`)).toBe(false);
        expect(context._isLocalOnlyDeleteTsId('not-an-id')).toBe(true);
    });
});

describe('F11 · 非法 ID 本地删除埋点上报', () => {
    it('扩展端写入文件、删除行数、testcase_id 明细与原因分布', async () => {
        (TelemetryService.sendTelemetryEvent as any).mockClear();
        const ctx = {
            session: { type: 'yaml' },
            getFilePath: () => '/tmp/tt/cases/a.yaml',
        } as any;

        await dispatchEditorMessage({
            type: 'deleteRowsLocalOnly',
            data: {
                tsIds: ['TESTCASE_ID', 'bad-id'],
                deletedRows: 3,
                source: 'selection',
                reasonCounts: { empty: 1, placeholder: 1, invalidFormat: 1 },
            },
        }, ctx);

        expect(TelemetryService.sendTelemetryEvent).toHaveBeenCalledWith(
            'editor.deleteRows.invalidLocalOnly',
            expect.objectContaining({
                fileFormat: 'yaml',
                filePath: 'a.yaml',
                deletedFilePath: '/tmp/tt/cases/a.yaml',
                localOnly: 'true',
                deleteSource: 'selection',
                deletedRows: '3',
                invalidEmptyCount: '1',
                invalidPlaceholderCount: '1',
                invalidFormatCount: '1',
                deletedTestcaseIds: 'TESTCASE_ID|bad-id',
                deletedTestcaseIdsCount: '2',
            }),
        );
    });
});
