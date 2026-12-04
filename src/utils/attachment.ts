/**
 * utils/attachment.ts
 * ----------------------------------------------------------------------------
 * 案例附件公共口径（扩展端）。
 *
 * 统一承载：
 *   - 禁止上传类型 / 单文件大小上限
 *   - 本地文件与接口返回记录的校验、归一化
 *
 * 使用方：
 *   - services/http.ts：上传接口返回记录归一化
 *   - utils/pushDataMapper.ts：推送 payload 的 fileList 映射
 *   - preValidate/validators.ts：案例合法性校验
 *   - handlers/editorMessageHandlers.ts：上传前本地校验
 */
import * as path from 'path';

/** 单文件最大 50 MiB（50 × 1024 × 1024 字节） */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** 禁止上传的附件扩展名（大小写不敏感，按最后一个后缀判断） */
export const FORBIDDEN_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
    'php', 'php5', 'php4', 'php3', 'php2', 'php1',
    'phtml', 'pht',
    'html', 'htm',
    'jsp', 'jspa', 'jspx', 'jsw', 'jsv', 'jspf', 'jhtml',
    'asp', 'aspx', 'asa', 'asax', 'ascx', 'ashx', 'asmx',
    'cer', 'swf',
    'htaccess', 'exe', 'bat', 'sh', 'svg',
    'csv', 'py', 'reg', 'cmd',
]);

/** 推送/存储口径一致的附件记录 */
export interface AttachmentRecord {
    /** 接口返回的 fileName（推送 payload 使用） */
    fileName: string;
    fileKey: string;
    fileSize: string;
    /** 本地原始文件名，仅用于界面展示；归一化/推送时不输出 */
    displayName?: string;
}

/** 单文件上传失败信息 */
export interface AttachmentUploadFailure {
    fileName: string;
    filePath: string;
    message: string;
}

/** 取文件名最后一个扩展名；.htaccess 特殊识别为 htaccess */
export function attachmentExtension(fileName: string): string {
    const base = String(fileName || '').split(/[\\/]/).pop() || '';
    const lower = base.toLowerCase();
    if (lower === '.htaccess' || lower.endsWith('.htaccess')) return 'htaccess';
    const idx = lower.lastIndexOf('.');
    return idx >= 0 ? lower.slice(idx + 1) : '';
}

/**
 * 本地上传前校验：禁止类型 + 单文件大小。
 * 通过返回 null，失败返回可直接展示的中文原因。
 */
export function validateAttachmentCandidate(fileName: string, sizeBytes?: number): string | null {
    const ext = attachmentExtension(fileName);
    if (ext && FORBIDDEN_ATTACHMENT_EXTENSIONS.has(ext)) {
        return `不允许上传该文件类型（.${ext}）`;
    }
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > MAX_ATTACHMENT_BYTES) {
        return '文件超过 50M，无法上传';
    }
    return null;
}

function safeString(v: any): string {
    if (v == null) return '';
    return typeof v === 'string' ? v : String(v);
}

/**
 * 归一化附件数组。
 *
 * - 接受数组，或数组 JSON 字符串（CSV「附件」单元格）。
 * - 无附件（空值 / 空串 / 空数组）返回 []。
 * - 关键字段缺失 / 类型错误 / 命中禁止类型 / 超过 50M → 抛错，消息可直接展示。
 * - fileKey 含 `+` `/` `=` 等字符时原样保留，不做 trim / encode。
 */
export function normalizeAttachmentRecords(value: any): AttachmentRecord[] {
    if (value == null || value === '') return [];

    let arr: any = value;
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) return [];
        try {
            arr = JSON.parse(text);
        } catch {
            throw new Error('附件数据不是合法的 JSON 数组');
        }
    }
    if (!Array.isArray(arr)) {
        throw new Error('附件数据必须是数组');
    }
    if (arr.length === 0) return [];

    return arr.map((raw: any, idx: number) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`第 ${idx + 1} 个附件记录格式错误`);
        }
        const fileName = safeString(raw.fileName).trim();
        const fileKey = raw.fileKey == null ? '' : safeString(raw.fileKey);
        const fileSizeRaw = raw.fileSize;
        if (!fileName) throw new Error(`第 ${idx + 1} 个附件缺少 fileName`);
        if (!fileKey) throw new Error(`第 ${idx + 1} 个附件缺少 fileKey`);
        if (fileSizeRaw == null || fileSizeRaw === '') throw new Error(`第 ${idx + 1} 个附件缺少 fileSize`);
        const fileSizeText = safeString(fileSizeRaw).trim();
        if (!/^\d+$/.test(fileSizeText)) throw new Error(`第 ${idx + 1} 个附件 fileSize 非法`);
        const sizeBytes = Number(fileSizeText);
        const invalid = validateAttachmentCandidate(fileName, sizeBytes);
        if (invalid) throw new Error(`第 ${idx + 1} 个附件${invalid}`);
        const displayName = safeString(raw.displayName).trim();
        return {
            fileName,
            fileKey,
            fileSize: fileSizeText,
            ...(displayName ? { displayName } : {}),
        };
    });
}

/** 是否为案例附件字段名（排除 `file_list` 被通用对象数组明细表逻辑接管） */
export function isAttachmentFieldName(name: string): boolean {
    const key = String(name || '').trim().toLowerCase();
    return key === 'file_list'
        || key === 'filelist'
        || key === 'attachment'
        || key === 'attachments'
        || key === '附件';
}

/** 从案例行读取附件字段（YAML `file_list` / CSV「附件」），与解析器共用同一套字段别名口径。 */
export function readAttachmentField(row: any): any {
    if (!row || typeof row !== 'object') return undefined;
    // 常用字段优先，保证跨格式稳定；其余别名统一交给 isAttachmentFieldName 判定，避免漏读漏校验。
    for (const key of ['file_list', '附件', 'attachment', 'fileList']) {
        if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
    }
    for (const key of Object.keys(row)) {
        if (isAttachmentFieldName(key)) return row[key];
    }
    return undefined;
}

/** 格式化为附件摘要，供 UI 与错误文案复用 */
export function formatAttachmentSummary(value: any): string {
    try {
        const records = normalizeAttachmentRecords(value);
        if (records.length === 0) return '';
        const first = records[0];
        return `${records.length} 个附件：${first.displayName || first.fileName}`;
    } catch {
        return '附件数据异常';
    }
}

/** 去掉路径中的文件名，仅用于日志/埋点，不改变 fileKey 本身 */
export function attachmentBaseName(filePath: string): string {
    return path.basename(filePath || '');
}
