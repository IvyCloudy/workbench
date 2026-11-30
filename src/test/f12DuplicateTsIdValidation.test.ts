/**
 * F12 · 同文件合法 testcase_id 重复校验
 * ----------------------------------------------------------------------------
 * 覆盖重复合法 ID 的 error 阻断、字段定位、丢弃行集合，以及占位 / 空值 /
 * 非法格式重复不叠加 duplicateTsId 失败。
 */
import { describe, it, expect } from 'vitest';
import { flattenFailuresByKind, runValidators } from '../preValidate/validators';

const VALID_ID = '123e4567-e89b-12d3-a456-426614174000';
const OTHER_ID = 'abcdef12-3456-7890-abcd-ef1234567890';

describe('F12 · 合法 testcase_id 重复校验', () => {
    const idx = (i: number) => i + 1;

    it('重复合法 ID 的所有行均 error 阻断，并定位到 testcase_id 列', () => {
        const rows = [
            { testcase_id: VALID_ID, name: '案例 A', path: '/p' },
            { testcase_id: VALID_ID.toUpperCase(), name: '案例 B', path: '/p' },
            { testcase_id: OTHER_ID, name: '案例 C', path: '/p' },
        ];
        const { failuresByKind, droppedIndex } = runValidators(rows as any, idx);

        const failures = failuresByKind.duplicateTsId || [];
        expect(failures.map(f => f.rowIndex)).toEqual([1, 2]);
        expect(failures[0].category).toBe('sourceId.dup');
        expect(failures[0].field).toBe('sourceId');
        expect(failures[0].severity).toBe('error');
        expect(droppedIndex.has(0)).toBe(true);
        expect(droppedIndex.has(1)).toBe(true);
        expect(droppedIndex.has(2)).toBe(false);
        expect(flattenFailuresByKind(failuresByKind)).toContain(failures[0]);
    });

    it('占位 / 空值 / 非法格式重复不叠加 duplicateTsId 失败', () => {
        const rows = [
            { testcase_id: 'TESTCASE_ID', name: '案例 A', path: '/p' },
            { testcase_id: 'TESTCASE_ID', name: '案例 B', path: '/p' },
            { testcase_id: '', name: '案例 C', path: '/p' },
            { testcase_id: '', name: '案例 D', path: '/p' },
            { testcase_id: 'bad-id', name: '案例 E', path: '/p' },
        ];
        const { failuresByKind } = runValidators(rows as any, idx);

        expect(failuresByKind.duplicateTsId).toBeUndefined();
        expect(failuresByKind.placeholder).toHaveLength(2);
        expect(failuresByKind.empty).toHaveLength(2);
        expect(failuresByKind.invalidFormat).toHaveLength(1);
    });
});
