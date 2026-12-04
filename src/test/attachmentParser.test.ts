/**
 * F13 · 附件字段解析器往返测试
 * 覆盖 YAML/JSON 中 file_list 不再被写成 "[object Object]"，且重新打开后可继续展示。
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { YamlFileParser } from '../parsers/yaml-parser';
import { JsonFileParser } from '../parsers/json-parser';

const RECORD = {
    fileName: 'e84b3886fa1cb224cab48f3fc605f020.json',
    fileKey: 'K+/=',
    fileSize: '83',
    displayName: 'test copy_副本.json',
};
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-parser-'));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('F13 · YAML 附件字段往返', () => {
    it('保存为对象数组，重新打开后保持 JSON 单元格形态', async () => {
        const parser = new YamlFileParser();
        const file = path.join(tmpDir, 'case.yaml');
        fs.writeFileSync(file, '- testcase_id: TC001\n  name: 用例A\n  file_list: ""\n', 'utf-8');

        const parsed = await parser.parse(file);
        expect((parsed.tableData.detailTables || []).some(t => t.field === 'file_list')).toBe(false);
        const ci = parsed.tableData.headers.indexOf('file_list');
        expect(ci).toBeGreaterThanOrEqual(0);
        parsed.tableData.rows[0][ci] = JSON.stringify([RECORD]);

        await parser.save(file, parsed.tableData, parsed.sourceData);
        const raw = fs.readFileSync(file, 'utf-8');
        expect(raw).not.toContain('[object Object]');
        expect(raw).toContain('fileName:');
        expect(raw).toContain('displayName:');

        const reloaded = await parser.parse(file);
        expect((reloaded.tableData.detailTables || []).some(t => t.field === 'file_list')).toBe(false);
        const reCi = reloaded.tableData.headers.indexOf('file_list');
        expect(JSON.parse(String(reloaded.tableData.rows[0][reCi]))).toEqual([RECORD]);
    });
});

describe('F13 · JSON 附件字段往返', () => {
    it('保存为对象数组，重新打开后保持 JSON 单元格形态', async () => {
        const parser = new JsonFileParser();
        const file = path.join(tmpDir, 'case.json');
        fs.writeFileSync(file, '[{"testcase_id":"TC001","name":"用例A","file_list":[]}]', 'utf-8');

        const parsed = await parser.parse(file);
        expect((parsed.tableData.detailTables || []).some(t => t.field === 'file_list')).toBe(false);
        const ci = parsed.tableData.headers.indexOf('file_list');
        parsed.tableData.rows[0][ci] = JSON.stringify([RECORD]);

        await parser.save(file, parsed.tableData, parsed.sourceData);
        const raw = fs.readFileSync(file, 'utf-8');
        expect(raw).not.toContain('[object Object]');
        expect(raw).toContain('"fileName"');
        expect(raw).toContain('"displayName"');

        const reloaded = await parser.parse(file);
        const reCi = reloaded.tableData.headers.indexOf('file_list');
        expect(JSON.parse(String(reloaded.tableData.rows[0][reCi]))).toEqual([RECORD]);
    });
});
