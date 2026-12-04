/**
 * F13 · 案例附件公共能力测试
 * 覆盖本地限制、记录归一化、推送映射、合法性校验与 multipart 构造。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import {
    attachmentExtension,
    normalizeAttachmentRecords,
    validateAttachmentCandidate,
    readAttachmentField,
    isAttachmentFieldName,
    MAX_ATTACHMENT_BYTES,
} from '../utils/attachment';
import { buildMultipartBody } from '../services/http';
import { mapRowToCaseItem, isMapError } from '../utils/pushDataMapper';
import { runValidators } from '../preValidate/validators';

const TS_ID = '123e4567-e89b-12d3-a456-426614174000';
const RECORD = { fileName: '不是表情包.png', fileKey: 'Ia+09qC/tx2B5ajyzUF1H8A==', fileSize: 40811 };

describe('F13 · 附件本地限制与归一化', () => {
    it('按最后一个扩展名拦截禁止类型，大小写不敏感', () => {
        expect(attachmentExtension('a.PHP')).toBe('php');
        expect(attachmentExtension('a.png.php')).toBe('php');
        expect(attachmentExtension('.htaccess')).toBe('htaccess');
        expect(validateAttachmentCandidate('a.PHP')).toMatch(/不允许上传/);
        expect(validateAttachmentCandidate('a.png')).toBeNull();
    });

    it('超过 50M 的文件不通过本地校验', () => {
        expect(validateAttachmentCandidate('big.png', MAX_ATTACHMENT_BYTES + 1)).toBe('文件超过 50M，无法上传');
        expect(validateAttachmentCandidate('ok.png', MAX_ATTACHMENT_BYTES)).toBeNull();
    });

    it('归一化记录时 fileSize 转字符串且 fileKey 原样保留', () => {
        const [record] = normalizeAttachmentRecords([RECORD]);
        expect(record).toEqual({ fileName: '不是表情包.png', fileKey: 'Ia+09qC/tx2B5ajyzUF1H8A==', fileSize: '40811' });
        expect(() => normalizeAttachmentRecords([{ ...RECORD, fileKey: '' }])).toThrow(/fileKey/);
    });

    it('字段别名在解析器与推送/校验之间口径一致', () => {
        const aliases = ['file_list', 'filelist', 'attachment', 'attachments', '附件', 'fileList'];
        for (const key of aliases) {
            expect(isAttachmentFieldName(key)).toBe(true);
            expect(readAttachmentField({ [key]: [RECORD] })).toEqual([RECORD]);
        }
        expect(isAttachmentFieldName('其他字段')).toBe(false);
    });

    it('multipart body 包含字段名、文件名与文件字节', () => {
        const body = buildMultipartBody('file', '中文.png', Buffer.from([1, 2, 3]), 'boundary123');
        const text = body.toString('utf8');
        expect(text).toContain('name="file"');
        expect(text).toContain('filename="中文.png"');
        expect(body.indexOf(Buffer.from([1, 2, 3]))).toBeGreaterThan(-1);
    });

    it('multipart 文件名中的 CRLF 不会注入额外请求头', () => {
        const body = buildMultipartBody('file', 'evil.png\r\nX-Injected: 1', Buffer.from([1]), 'boundary123');
        const text = body.toString('utf8');
        expect(text).toContain('filename="evil.pngX-Injected: 1"');
        expect(text).not.toContain('\r\nX-Injected: 1');
    });
});

describe('F13 · 推送 payload 的 fileList', () => {
    it('YAML 行有附件时映射 fileList，无附件时不输出该字段', () => {
        const base = {
            testcase_id: TS_ID,
            name: '案例 A',
            path: '功能/测试点/末级',
            test_type: '手工',
            steps: [{ operation: '操作', ui_expected: ['结果'] }],
        };
        const withFile = mapRowToCaseItem({ ...base, file_list: [RECORD] });
        expect(withFile.fileList).toEqual([{ ...RECORD, fileSize: '40811' }]);
        expect(withFile.fileList[0].fileSize).toBe('40811');

        const withoutFile = mapRowToCaseItem({ ...base });
        expect(withoutFile).not.toHaveProperty('fileList');
    });

    it('CSV 附件列 JSON 字符串也可映射', () => {
        const row = {
            testcase_id: TS_ID,
            '名称': '案例 A',
            '路径': '功能/测试点/末级',
            '执行方式': '手工',
            '步骤描述': '步骤1:\n操作',
            '预期结果': '【UI检查】\n结果',
            '附件': JSON.stringify([RECORD]),
        };
        const item = mapRowToCaseItem(row);
        expect(item.fileList).toEqual([{ ...RECORD, fileSize: '40811' }]);
    });

    it('附件记录缺字段时抛结构化映射错误', () => {
        const row = {
            testcase_id: TS_ID,
            name: '案例 A',
            path: '功能/测试点/末级',
            test_type: '手工',
            steps: [{ operation: '操作', ui_expected: ['结果'] }],
            file_list: [{ fileName: 'a.png', fileSize: 1 }],
        };
        try {
            mapRowToCaseItem(row);
            throw new Error('should have thrown');
        } catch (err: any) {
            expect(isMapError(err)).toBe(true);
            expect(err.reason).toBe('invalidAttachment');
        }
    });
});

describe('F13 · 附件合法性校验', () => {
    it('非法附件记录作为 error 失败并定位 fileList', () => {
        const rows = [
            {
                testcase_id: TS_ID,
                name: '案例 A',
                path: '功能/测试点/末级',
                test_type: '手工',
                steps: [{ operation: '操作', ui_expected: ['结果'] }],
                file_list: [{ fileName: 'a.png', fileKey: '', fileSize: 1 }],
            },
        ];
        const { failuresByKind, droppedIndex } = runValidators(rows as any, (i: number) => i + 1);
        const failures = failuresByKind['attachmentInvalid'] || [];
        expect(failures).toHaveLength(1);
        expect(failures[0].field).toBe('fileList');
        expect(failures[0].severity).toBe('error');
        expect(droppedIndex.has(0)).toBe(true);
    });

    it('无附件字段不产生失败', () => {
        const rows = [{ testcase_id: TS_ID, name: '案例 A', file_list: [] }];
        const { failuresByKind } = runValidators(rows as any, (i: number) => i + 1);
        expect(failuresByKind['attachmentInvalid']).toBeUndefined();
    });

    it('旧附件记录中的 displayName 被剔除，展示统一用 fileName', () => {
        const rows = [{
            testcase_id: TS_ID,
            name: '案例 A',
            path: '功能/测试点/末级',
            test_type: '手工',
            steps: [{ operation: '操作', ui_expected: ['结果'] }],
            file_list: [{
                fileName: 'e84b3886fa1cb224cab48f3fc605f020.json',
                fileKey: 'K+/=',
                fileSize: 83,
                displayName: 'test copy_副本.json',
            }],
        }];
        const { failuresByKind } = runValidators(rows as any, (i: number) => i + 1);
        expect(failuresByKind['attachmentInvalid']).toBeUndefined();
        expect(normalizeAttachmentRecords(rows[0].file_list)[0]).toEqual({
            fileName: 'e84b3886fa1cb224cab48f3fc605f020.json',
            fileKey: 'K+/=',
            fileSize: '83',
        });
    });
});

describe('F13 · webview 附件列表归一化', () => {
    const coreSource = fs.readFileSync(
        path.resolve(__dirname, '../../media/pages/table-editor/editor/01-core.js'),
        'utf8',
    );
    const start = coreSource.indexOf('function parseAttachmentRecordsForUiStrict');
    const end = coreSource.indexOf('// MBT 案例仅允许修改路径列');
    const sandbox = { console: { error: () => {} } };
    vm.runInNewContext(
        coreSource.slice(start, end)
        + '\nglobalThis.__attachmentUi = { parseAttachmentRecordsForUiStrict, normalizeAttachmentRecordsForUi, formatAttachmentSummaryForUi };',
        sandbox,
    );
    const ui = (sandbox as any).__attachmentUi;

    it('过滤旧数据里的空记录，只展示合法附件', () => {
        const raw = JSON.stringify([
            {}, '', { fileName: '缺字段.png' },
            {
                fileName: '关联样例_login.yaml',
                fileKey: 'K+/=',
                fileSize: 459044,
                displayName: '旧展示名.yaml',
            },
        ]);
        expect(ui.formatAttachmentSummaryForUi(raw)).toBe('1 个附件：关联样例_login.yaml');
    });

    it('区分合法空数组与解析失败', () => {
        expect(ui.parseAttachmentRecordsForUiStrict('[]').ok).toBe(true);
        expect(ui.parseAttachmentRecordsForUiStrict('not json').ok).toBe(false);
        expect(ui.parseAttachmentRecordsForUiStrict('{}').ok).toBe(false);
    });

    it('识别 attachments 列别名', () => {
        const colStart = coreSource.indexOf('var _attachmentColCache');
        const colEnd = coreSource.indexOf('// 列结构变更');
        const colSandbox = { S: { data: { headers: ['名称', 'attachments'] } } };
        vm.runInNewContext(
            coreSource.slice(colStart, colEnd)
            + '\nglobalThis.__getAttachmentColIndex = getAttachmentColIndex;',
            colSandbox,
        );
        expect((colSandbox as any).__getAttachmentColIndex()).toBe(1);
    });
});
