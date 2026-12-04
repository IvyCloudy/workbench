/**
 * ============================================================================
 *  services/http.ts
 *  与后端 API 交互的 HTTP 客户端
 * ----------------------------------------------------------------------------
 *  职责：
 *    1. 从 storage 读取 apiUrl / token 等配置，组装请求头
 *    2. 自动注入 SM2 时间戳签名（X-Timestamp / X-Signature）
 *    3. 封装 4 个业务接口：fetchTaskTree / queryTestCases / batchImportData / pushTestCase
 *    4. 统一翻译网络错误码（ECONNREFUSED 等）为可读中文提示
 *  设计要点：
 *    - 推送链路为关键链路：pushTestCase 会打印完整请求/响应日志（敏感头脱敏）
 *    - 请求超时可通过 AppConfig.requestTimeoutMs（app-config.json）配置；未配置时：所有业务接口统一默认 90 秒（DEFAULT_TIMEOUT / PUSH_DEFAULT_TIMEOUT / 删除相关常量）
 *    - localhost 一律改写为 127.0.0.1，规避部分系统 IPv6 解析问题
 * ============================================================================
 */
import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import { readConfig } from './storage';
import { TelemetryService } from '../utils/telemetry';
import {
    normalizeAttachmentRecords,
    validateAttachmentCandidate,
    type AttachmentRecord,
} from '../utils/attachment';

// 扩展上下文单例：编辑期/推送前校验（editValidationHandler / stepPreValidate / batchPreValidate）
// 需调用 query-tco-path 接口，而该接口依赖 ExtensionContext 读取 apiUrl / authToken 等配置。
// 因 ExtensionContext 无法在模块内自行获取，这里在 activate 阶段通过 setExtensionContext 注入一次。
let _extensionContext: vscode.ExtensionContext | undefined;
function getExtensionContext(): vscode.ExtensionContext | undefined {
    return _extensionContext;
}
export function setExtensionContext(ctx: vscode.ExtensionContext): void {
    _extensionContext = ctx;
}
import { stackHead } from './utils';
import { telemetryTsIdListProps } from '../utils/telemetryProps';
import { normalizeSourceId } from '../utils/testcaseId';
import { mapRowToCaseItem } from '../utils/pushDataMapper';
import type { AppConfig, ApiResponse, QueryOptions } from '../types';

// 日志时间戳（ISO8601 含毫秒），用于删除接口等链路日志对齐时序
function _ts(): string {
    return new Date().toISOString();
}

// ============================================
// 类型
// ============================================

export interface HttpResponse<T = any> {
    status: number;
    data: T;
}

// ============================================
// 配置
// ============================================

/** 通用接口默认超时（查询 / 签名等），与删除链路统一为 90 秒 */
const DEFAULT_TIMEOUT = 90 * 1000;
/** 推送接口默认超时，与删除链路统一为 90 秒 */
const PUSH_DEFAULT_TIMEOUT = 90 * 1000;
/**
 * 删除「确认」接口默认超时（预检）。
 *
 * 背景：与编辑器内删除预检（CONFIRM_TIMEOUT_MS = 90s，见前端 03d-row-ops.js）
 * 对齐，统一为 90 秒。超过该时长仍未返回即判定为接口超时，删除流程进入
 * 「预检异常」分支（阻断删除、由 did 阶段重建文件）。
 *
 * 与推送接口同款"下限保护"原则：取 max(本值, app-config 的 requestTimeoutMs)，
 * 不被更小的通用配置值覆盖。
 */
const CONFIRM_DELETE_DEFAULT_TIMEOUT = 90 * 1000;

/**
 * 删除「案例」接口默认超时（真实删除，与确认接口、编辑器预检统一为 90 秒）。
 *
 * 背景：该接口按 sourceIds 批量删除线上案例，案例数较多时后端需逐条处理，
 * 且可能需要一并清理关联的执行/缺陷关系，耗时显著高于普通查询接口。
 *
 * 沿用 DEFAULT_TIMEOUT(10s) 的额外风险在于：超时后客户端放弃等待，但**后端
 * 可能已经完成了删除** —— 会造成"线上已删、本地却判定为失败并保留案例行"的
 * 数据不一致；而确认接口超时只是安全阻断（不删任何东西），后果轻得多。
 * 与推送接口同款"下限保护"原则：不被更小的通用配置值覆盖。
 */
const DELETE_CASE_DEFAULT_TIMEOUT = 90 * 1000;

/**
 * 解析接口超时时间：优先级为
 *   1. app-config.json 的 requestTimeoutMs（如登录后下发）
 *   2. 调用方传入的 fallback（推送 / 查询 / 删除等统一默认 90 秒）
 * 任一来源为非正数 / 非数字时自动跳过，最终保证返回有效正数。
 */
function resolveTimeout(cfg: AppConfig | undefined, fallback: number): number {
    // 1) app-config.json
    const cfgVal = cfg?.requestTimeoutMs;
    if (typeof cfgVal === 'number' && cfgVal > 0 && !Number.isNaN(cfgVal)) {
        return cfgVal;
    }
    // 2) 默认值
    return fallback;
}

async function getApiBaseUrl(context: vscode.ExtensionContext): Promise<string> {
    const cfg = await readConfig(context);
    let url = (cfg.apiUrl || 'http://127.0.0.1:8081').trim();
    // 去掉尾部斜杠
    while (url.endsWith('/')) url = url.slice(0, -1);
    return url;
}

// ============================================
// 附件上传：multipart/form-data
// ============================================

/** 构造单个文件的 multipart body（纯函数，便于测试）。 */
export function buildMultipartBody(
    fieldName: string,
    fileName: string,
    fileBuffer: Buffer,
    boundary: string,
): Buffer {
    const safeName = String(fileName || '').replace(/[\r\n"]/g, '');
    const encoded = encodeURIComponent(safeName);
    const head = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${fieldName}"; filename="${safeName}"; filename*=UTF-8''${encoded}\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
        'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    return Buffer.concat([head, fileBuffer, tail]);
}

/**
 * 上传单个附件文件。
 *
 * - 成功判定：returnCode === 'SUC0000'（即使同时带 errorMsg 也按成功处理）
 * - fileSize 统一转字符串；fileKey 原样保留
 */
export async function uploadAttachmentFile(filePath: string): Promise<AttachmentRecord> {
    const context = getExtensionContext();
    if (!context) throw new Error('附件上传服务尚未初始化，请重新打开编辑器');

    const fileName = path.basename(filePath || '');
    const started = Date.now();
    try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) throw new Error('选择的附件不是文件');
        const localError = validateAttachmentCandidate(fileName, stat.size);
        if (localError) throw new Error(localError);

        const fileBuffer = await fs.promises.readFile(filePath);
        const sizeError = validateAttachmentCandidate(fileName, fileBuffer.length);
        if (sizeError) throw new Error(sizeError);
        const boundary = `----XsAttachment${Date.now()}${Math.floor(Math.random() * 1e6)}`;
        const body = buildMultipartBody('file', fileName, fileBuffer, boundary);

        const headers = await buildHeaders(context);
        delete headers['Content-Type'];
        headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        const url = `${await getApiBaseUrl(context)}/api/v1/file-upload`;
        const response = await makeRequest<any>('POST', url, headers, body, resolveTimeout(undefined, DEFAULT_TIMEOUT));
        const data = response?.data || {};
        if (data.returnCode !== 'SUC0000') {
            console.error('[attachment] 上传接口异常响应:', JSON.stringify(data).slice(0, 1000));
            const code = String(data.returnCode || '未知返回码');
            const detail = String(data.errorMsg || '').trim();
            throw new Error(`附件上传失败（${code}）${detail ? '：' + detail : ''}`);
        }
        if (!data.body) {
            throw new Error('附件上传成功但未返回文件信息');
        }
        const [record] = normalizeAttachmentRecords([data.body]);
        TelemetryService.sendTelemetryEvent('api.fileUpload.ok', {
            returnCode: 'SUC0000',
            costMs: String(Date.now() - started),
            fileName: record.fileName,
        });
        return record;
    } catch (err: any) {
        const errorMessage = String(err?.message || err || '附件上传失败');
        TelemetryService.sendTelemetryErrorEvent('api.fileUpload.fail', {
            errorMessage: errorMessage.slice(0, 500),
            costMs: String(Date.now() - started),
            fileName,
        });
        throw new Error(errorMessage);
    }
}

// ============================================
// 内部：构造请求头（含 SM2 签名）
// ============================================

async function buildHeaders(context: vscode.ExtensionContext): Promise<Record<string, string>> {
    const appConfig = await readConfig(context);
    const headers: Record<string, string> = {
        'Content-Type': 'application/json'
    };

    if (appConfig.authToken) headers['Authorization'] = 'Bearer ' + appConfig.authToken;
    if (appConfig.userId) headers['X-User-Id'] = appConfig.userId;
    if (appConfig.userName) headers['X-User-Name'] = encodeURIComponent(appConfig.userName);

    addSm2Signature(headers, appConfig);
    return headers;
}

function addSm2Signature(headers: Record<string, string>, appConfig: AppConfig): void {
    const publicKey = appConfig.sm2PublicKey;
    if (!publicKey) return;

    try {
        const sm2 = require('sm-crypto').sm2;
        const timestamp = Date.now();
        headers['X-Timestamp'] = String(timestamp);
        headers['X-Signature'] = sm2.doEncrypt(String(timestamp), publicKey);
    } catch (error) {
        console.error('[http] SM2 签名失败:', error);
        TelemetryService.sendTelemetryErrorEvent('http.sm2.signFailed', { errorMessage: String((error as any)?.message || String(error)).slice(0, 500), stackHead: stackHead(error) });
    }
}

// ============================================
// 内部：curl 兜底请求
// ----------------------------------------------------------------------------
// 背景：VSCode 扩展宿主的 Node http 客户端在某些场景下会出现
//   "响应头拿到但 data 事件一次都不触发" 的诡异现象（chunked / Content-Length
//   都无法规避），curl / 独立 Node 进程均能正常拿到 body。
// 因此在 Node http 拿到 status=200 但 bytes=0 且 header 声明有 content-length
// 时，自动 fallback 到 curl 子进程重试一次。
// ============================================

interface CurlResult {
    status: number;
    bodyText: string;
}

async function curlRequest(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: string | Buffer,
    timeoutMs: number = DEFAULT_TIMEOUT
): Promise<CurlResult> {
    // curl 的 --data-binary 不接 Buffer；二进制请求体先落临时文件，用 @file 原样发送，
    // 避免走字符串拼接破坏 multipart 文件字节。
    let tempFile: string | undefined;
    let curlBody: string | undefined;
    if (Buffer.isBuffer(body)) {
        tempFile = path.join(os.tmpdir(), `xs-http-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
        await fs.promises.writeFile(tempFile, body);
        curlBody = `@${tempFile}`;
    } else if (body != null && body !== '') {
        curlBody = body;
    }

    try {
        return await new Promise<CurlResult>((resolve, reject) => {
            const args: string[] = ['-sS', '-X', method, '-o', '-', '-w', '\n__CURL_HTTP_CODE__%{http_code}'];
            for (const [k, v] of Object.entries(headers)) {
                if (v == null) continue;
                args.push('-H', `${k}: ${v}`);
            }
            if (curlBody != null) {
                args.push('--data-binary', curlBody);
            }
            args.push(url);

            execFile('curl', args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
                if (err) {
                    // execFile 超时（超时 kill 进程）时 err 可能带 code=ETIMEDOUT / killed=true，
                    // 但 message 不一定含"超时"字样；显式识别，产出可被上层识别为"请求超时"的文案。
                    const isTimeout = (err as any).code === 'ETIMEDOUT' || (err as any).killed === true
                        || /timed out|timeout/i.test((err as any).message || '');
                    if (isTimeout) {
                        reject(new Error('请求超时（curl 兜底），请检查后端服务是否可用'));
                        return;
                    }
                    reject(new Error(`curl 兜底请求失败: ${(err as any).message || err}${stderr ? ' | ' + stderr : ''}`));
                    return;
                }
                const out = String(stdout || '');
                const marker = '__CURL_HTTP_CODE__';
                const idx = out.lastIndexOf(marker);
                let status = 0;
                let bodyText = out;
                if (idx >= 0) {
                    status = parseInt(out.slice(idx + marker.length).trim(), 10) || 0;
                    bodyText = out.slice(0, idx);
                    // 去掉我们自己插入的换行分隔符
                    if (bodyText.endsWith('\n')) bodyText = bodyText.slice(0, -1);
                }
                resolve({ status, bodyText });
            });
        });
    } finally {
        if (tempFile) {
            await fs.promises.unlink(tempFile).catch(() => { /* 临时文件清理失败不影响主流程 */ });
        }
    }
}

// ============================================
// 内部：执行 HTTP 请求
// ============================================

function makeRequest<T = any>(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: string | Buffer,
    timeoutMs: number = DEFAULT_TIMEOUT
): Promise<HttpResponse<T>> {
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url);
        if (urlObj.hostname === 'localhost') urlObj.hostname = '127.0.0.1';

        // 禁用 keep-alive，避免扩展宿主中复用陈旧 socket 导致 res 只触发 end 而不触发 data
        // 同时显式带上 Content-Length，明确 body 边界，规避某些中间层/服务端识别问题
        // Buffer 用于 multipart 上传：避免二进制内容被二次 UTF-8 编码破坏。
        const bodyBuffer = Buffer.isBuffer(body) ? body : (body ? Buffer.from(body, 'utf8') : undefined);
        const finalHeaders: Record<string, string> = { ...headers, 'Connection': 'close' };
        if (bodyBuffer) finalHeaders['Content-Length'] = String(bodyBuffer.length);

        const options: http.RequestOptions = {
            hostname: urlObj.hostname,
            port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
            path: urlObj.pathname + urlObj.search,
            method,
            headers: finalHeaders,
            agent: false,
        };

        const client = urlObj.protocol === 'https:' ? https : http;
        const req = client.request(options, (res) => {
            res.setEncoding('utf8');
            let data = '';
            let chunkCount = 0;
            res.on('data', chunk => { data += chunk; chunkCount++; });
            res.on('end', async () => {
                // 诊断日志：对删除接口打印原始字节流，便于定位 body 为空/被中间层改写的问题
                if (urlObj.pathname && urlObj.pathname.indexOf('/delete-testcase') >= 0) {
                    console.log('[makeRequest][delete-testcase][原始响应] ' + _ts() + ' status=%d bytes=%d chunks=%d headers=%s raw=%s',
                        res.statusCode || 0,
                        Buffer.byteLength(data, 'utf8'),
                        chunkCount,
                        JSON.stringify(res.headers),
                        data.slice(0, 500));
                }

                // 兜底：Node http 拿到 status=2xx 但 bytes=0，而响应头里声明了非零 content-length
                // 这是 VSCode 扩展宿主的已知劫持问题，转用 curl 子进程重试
                const status = res.statusCode || 0;
                const bytes = Buffer.byteLength(data, 'utf8');
                const declaredLen = parseInt(String(res.headers['content-length'] || '0'), 10) || 0;
                // multipart 请求体是 Buffer：curlRequest 已改为临时文件透传，可安全兜底空响应。
                if (bytes === 0 && status >= 200 && status < 300 && declaredLen > 0) {
                    console.warn('[makeRequest][fallback] Node http body 为空但服务端声明 content-length=%d，改用 curl 重试 url=%s',
                        declaredLen, url);
                    try {
                        const curlResp = await curlRequest(method, url, finalHeaders, body, timeoutMs);
                        if (urlObj.pathname && urlObj.pathname.indexOf('/delete-testcase') >= 0) {
                            console.log('[makeRequest][delete-testcase][curl兜底] ' + _ts() + ' status=%d bytes=%d raw=%s',
                                curlResp.status,
                                Buffer.byteLength(curlResp.bodyText, 'utf8'),
                                curlResp.bodyText.slice(0, 500));
                        }
                        try {
                            const responseData = curlResp.bodyText ? JSON.parse(curlResp.bodyText) : {};
                            resolve({ status: curlResp.status || status, data: responseData });
                        } catch {
                            resolve({ status: curlResp.status || status, data: { raw: curlResp.bodyText } as T });
                        }
                        return;
                    } catch (fallbackErr) {
                        console.error('[makeRequest][fallback] curl 兜底失败:', (fallbackErr as any)?.message || fallbackErr);
                        // 兜底也失败则维持原逻辑（返回空 body）
                    }
                }

                try {
                    const responseData = data ? JSON.parse(data) : {};
                    resolve({ status: status || 200, data: responseData });
                } catch {
                    resolve({ status: status || 200, data: { raw: data } as T });
                }
            });
        });

        req.on('error', (err: NodeJS.ErrnoException) => {
            const target = `${urlObj.hostname}:${urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80)}`;
            const code = err.code || 'UNKNOWN';
            TelemetryService.sendTelemetryErrorEvent('http.request.error', { errCode: code, target });
            switch (err.code) {
                case 'ECONNREFUSED':
                    reject(new Error(`无法连接后端服务（${target}），请确认服务已启动`));
                    break;
                case 'ETIMEDOUT':
                    reject(new Error(`连接后端服务超时（${target}），请检查网络或服务状态`));
                    break;
                case 'ENOTFOUND':
                    reject(new Error(`无法解析后端服务地址（${urlObj.hostname}），请检查配置`));
                    break;
                case 'ECONNRESET':
                    reject(new Error(`后端服务连接被重置（${target}），请稍后重试`));
                    break;
                default:
                    reject(err);
            }
        });
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('请求超时，请检查后端服务是否可用'));
        });
        req.setTimeout(timeoutMs);

        if (bodyBuffer) req.write(bodyBuffer);
        req.end();
    });
}

/**
 * 发送 HTTP 请求（通用方法，纯发送）
 *
 * 支持 GET / POST / PUT / DELETE 四种方法：
 *   - GET：data 作为 query string 拼接到 url（data 为对象时；非对象 / null 则忽略）
 *   - POST / PUT / DELETE：data 序列化为 JSON 后作为请求体（data 为 null / undefined 则不带 body）
 *
 * 纯粹的请求发送方法：不含 localhost/127.0.0.1 改写、不含 curl 兜底等特殊处理。
 *
 * @returns 解析后的响应体（any）。若响应体不是合法 JSON，返回 { raw: <原始文本> }。
 */
export async function sendHttpRequest(
    url: string,
    method: string = 'GET',
    headers: Record<string, string> = {},
    data: any = null
): Promise<any> {
    try {
        const m = (method || 'GET').toUpperCase();

        let targetUrl = url;
        let body: string | undefined;

        if (m === 'GET') {
            if (data != null && typeof data === 'object') {
                const qs = Object.entries(data)
                    .filter(([, v]) => v !== undefined && v !== null)
                    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
                    .join('&');
                if (qs) {
                    targetUrl += (targetUrl.includes('?') ? '&' : '?') + qs;
                }
            }
        } else {
            // POST / PUT / DELETE 等带 body 的方法
            if (data !== null && data !== undefined) {
                body = typeof data === 'string' ? data : JSON.stringify(data);
            }
        }

        const urlObj = new URL(targetUrl);
        const bodyBuffer = body ? Buffer.from(body, 'utf8') : undefined;
        const options: http.RequestOptions = {
            hostname: urlObj.hostname,
            port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
            path: urlObj.pathname + urlObj.search,
            method: m,
            headers: headers,
        };

        return await new Promise<any>((resolve, reject) => {
            const req = (urlObj.protocol === 'https:' ? https : http).request(options, (res) => {
                res.setEncoding('utf8');
                let dataStr = '';
                res.on('data', (chunk) => { dataStr += chunk; });
                res.on('end', () => {
                    if (!dataStr) { resolve({}); return; }
                    try {
                        resolve(JSON.parse(dataStr));
                    } catch {
                        resolve({ raw: dataStr });
                    }
                });
            });

            req.on('error', (err) => reject(err));
            req.setTimeout(DEFAULT_TIMEOUT, () => {
                req.destroy();
                reject(new Error('请求超时'));
            });

            if (bodyBuffer) req.write(bodyBuffer);
            req.end();
        });
    } catch (err: any) {
        const msg = err?.message || String(err);
        console.error('[sendHttpRequest] 请求异常:', msg, err);
        throw new Error(`sendHttpRequest 请求失败: ${msg}`);
    }
}

async function post<T = any>(
    context: vscode.ExtensionContext,
    url: string,
    data?: any,
    timeoutMs: number = DEFAULT_TIMEOUT
): Promise<HttpResponse<T>> {
    const headers = await buildHeaders(context);
    const body = data ? JSON.stringify(data) : undefined;
    return makeRequest<T>('POST', url, headers, body, timeoutMs);
}

// ============================================
// 业务 API
// ============================================

/**
 * 获取测试任务树
 */
export async function fetchTaskTree(context: vscode.ExtensionContext): Promise<any[]> {
    const url = `${await getApiBaseUrl(context)}/test-task/task-tree`;
    const appConfig = await readConfig(context);
    TelemetryService.sendTelemetryEvent('api.fetchTaskTree.start', {});
    const _start = Date.now();
    const response = await post<ApiResponse<any[]>>(context, url, {}, resolveTimeout(appConfig, DEFAULT_TIMEOUT));
    const _costMs = String(Date.now() - _start);
    maybeReportAuthFailure(response.status, 'fetchTaskTree');
    if (response.data.returnCode === 'SUC0000') {
        TelemetryService.sendTelemetryEvent('api.fetchTaskTree.ok', { returnCode: response.data.returnCode, costMs: _costMs });
        return response.data.body || [];
    }
    TelemetryService.sendTelemetryErrorEvent('api.fetchTaskTree.fail', { returnCode: response.data.returnCode || '', costMs: _costMs });
    throw new Error(response.data.errorMsg || '获取任务树失败');
}

/**
 * 查询测试案例
 */
export async function queryTestCases(
    context: vscode.ExtensionContext,
    opts: QueryOptions
): Promise<ApiResponse> {
    const url = `${await getApiBaseUrl(context)}/test-task/test-case`;

    const body: Record<string, any> = {
        testTaskNo: opts.testTaskNo,
        subTestTaskName: opts.subTestTaskName,
        testPhaseName: opts.testPhaseName || '',
        currentPage: opts.currentPage,
        pageSize: opts.pageSize
    };
    if (opts.testCaseNo) body.testCaseNo = opts.testCaseNo;
    if (opts.testCaseName) body.testCaseName = opts.testCaseName;
    if (opts.testCasePath) body.testCasePath = opts.testCasePath;
    if (opts.testCasePriority) body.testCasePriority = opts.testCasePriority;
    if (opts.testType) body.testType = opts.testType;
    if (opts.type) body.type = opts.type;

    const _start = Date.now();
    const response = await post<ApiResponse>(context, url, body, resolveTimeout(await readConfig(context), DEFAULT_TIMEOUT));
    maybeReportAuthFailure(response.status, 'queryTestCases');
    TelemetryService.sendTelemetryEvent('api.queryTestCases.done', {
        returnCode: response.data.returnCode || '',
        currentPage: String(opts.currentPage || 1),
        costMs: String(Date.now() - _start),
    });
    return response.data;
}

/**
 * 查询线上案例路径（tcoPath）合法性信息。
 * 入参：taskInfo { testTaskNo, subTestTaskId } + tcoPath[]，
 * 返回每个路径的 tcoType / pointTotal / type 等，供「打开文件 / 推送前」共用的路径合法性校验判定。
 *   · tcoType=1 → 功能条目
 *   · tcoType=2 & pointTotal>1 → 非末级测试要点
 *   · tcoType=2 & pointTotal=0 & type=3 → 测试要点不存在
 */
export interface TcoPathQueryItem {
    tcoPath: string;
    tcoType: number;
    caseTotal: number;
    pointTotal: number;
    type: number;
    data: any[];
}

/** 案例路径合法性校验接口的专用超时（优化 2）：打开校验等场景不应长时间阻塞，故单独封顶 8s。 */
const QUERY_TCO_PATH_TIMEOUT = 8 * 1000;

export async function queryTcoPath(
    taskInfo: { testTaskNo: string; subTestTaskId: string },
    tcoPaths: string[],
    timeoutMs: number = QUERY_TCO_PATH_TIMEOUT,
): Promise<TcoPathQueryItem[]> {
    if (!tcoPaths || tcoPaths.length === 0) return [];
    const ctx = getExtensionContext();
    if (!ctx) {
        console.warn('[queryTcoPath] 扩展上下文未初始化，跳过案例路径校验');
        return [];
    }
    const url = `${await getApiBaseUrl(ctx)}/test-task/query-tco-path`;
    const body = { taskInfo, tcoPath: tcoPaths };
    const cfg = await readConfig(ctx);
    // 封顶到专用超时：即使 app-config 的 requestTimeoutMs 更大，本校验调用最多等 8s，
    // 避免后端异常时打开/推送前校验长时间挂起（DEFAULT_TIMEOUT 为 90s）。
    const effectiveTimeout = Math.min(resolveTimeout(cfg, timeoutMs), timeoutMs);
    const _start = Date.now();
    const response = await post<{ errorMsg: string; body: TcoPathQueryItem[]; returnCode: string }>(
        ctx, url, body, effectiveTimeout,
    );
    const _costMs = String(Date.now() - _start);
    if (response.data.returnCode !== 'SUC0000') {
        TelemetryService.sendTelemetryErrorEvent('api.queryTcoPath.fail', {
            returnCode: response.data.returnCode || '',
            costMs: _costMs,
        });
        throw new Error(response.data.errorMsg || '查询案例路径合法性失败');
    }
    TelemetryService.sendTelemetryEvent('api.queryTcoPath.ok', {
        returnCode: response.data.returnCode,
        pathCount: String(tcoPaths.length),
        costMs: _costMs,
    });
    return response.data.body || [];
}

/**
 * 批量导入数据
 */
export async function batchImportData(
    context: vscode.ExtensionContext,
    opts: { selectedRows: any[]; headers: string[] }
): Promise<ApiResponse> {
    const url = `${await getApiBaseUrl(context)}/test-task/batch-import`;
    const body = { headers: opts.headers, rows: opts.selectedRows };
    const _start = Date.now();
    const response = await post<ApiResponse>(context, url, body, resolveTimeout(await readConfig(context), DEFAULT_TIMEOUT));
    maybeReportAuthFailure(response.status, 'batchImport');
    TelemetryService.sendTelemetryEvent('api.batchImport.done', {
        returnCode: response.data.returnCode || '',
        totalRows: String(opts.selectedRows.length),
        costMs: String(Date.now() - _start),
    });
    return response.data;
}

/**
 * 推送测试案例数据
 *
 * @param artifactId   推送的文件名（如 testcases.csv）
 * @param taskInfo     必填，从文件路径解析得到的任务信息
 *                     目录格式：测试任务/<testTaskNo>_<subTestTaskName>/测试案例/<file>
 *
 * 注：所有推送都会按 mapRowToCaseItem 进行字段映射（其内部按行表头自动选择
 *     中文 CSV / YAML 结构化分支），保证 caseList[] 始终符合后端契约。
 */
export async function pushTestCase(
    context: vscode.ExtensionContext,
    data: any[],
    taskInfo: { testTaskNo: string; subTestTaskId: string },
    artifactId: string,
    sourcePlatform: string = 'testAgent'
): Promise<ApiResponse> {
    const url = `${await getApiBaseUrl(context)}/test-task/push-testcase`;
    const caseList = data.map(mapRowToCaseItem);
    const body = {
        testTaskNo: taskInfo.testTaskNo,
        subTestTaskId: taskInfo.subTestTaskId,
        designer: "",
        artifactId,
        sourcePlatform,
        caseList
    };

    // 打印完整请求（headers 中的敏感字段做脱敏）
    const headers = await buildHeaders(context);
    const safeHeaders = maskSensitiveHeaders(headers);
    const bodyStr = JSON.stringify(body);
    console.log('[推送][请求] ───────────────────────────────');
    console.log('[推送][请求] POST', url);
    console.log('[推送][请求] headers:', JSON.stringify(safeHeaders, null, 2));
    console.log('[推送][请求] body  :', JSON.stringify(body, null, 2));
    console.log(`[推送][请求] 数据行数=${data.length}, body 字节=${Buffer.byteLength(bodyStr, 'utf8')}`);

        const _apiStart = Date.now();
        const appConfig = await readConfig(context);
        // 推送超时下限为 90 秒（PUSH_DEFAULT_TIMEOUT）：
        // 不被 app-config 的通用 requestTimeoutMs（默认 10s）覆盖；
        // 仅当用户显式配置更大的超时（>90 秒）时才采用配置值。
        const pushTimeout = Math.max(PUSH_DEFAULT_TIMEOUT, appConfig?.requestTimeoutMs || 0);
        try {
            const response = await makeRequest<ApiResponse>('POST', url, headers, bodyStr, pushTimeout);
        console.log('[推送][响应] status=', response.status,
            'returnCode=', (response.data as any)?.returnCode,
            'errorMsg=', (response.data as any)?.errorMsg || '');
        console.log('[推送][响应] body  :', JSON.stringify(response.data, null, 2));

        maybeReportAuthFailure(response.status, 'pushTestCase');
        const _rc = (response.data as any)?.returnCode || '';
        const _success = _rc === 'SUC0000';
        if (_success) {
            TelemetryService.sendTelemetryEvent('api.pushTestCase.ok', {
                httpStatus: String(response.status),
                totalRows: String(data.length),
                bytes: String(Buffer.byteLength(bodyStr, 'utf8')),
                costMs: String(Date.now() - _apiStart),
            });
        } else {
            TelemetryService.sendTelemetryErrorEvent('api.pushTestCase.fail', {
                httpStatus: String(response.status),
                returnCode: _rc,
                totalRows: String(data.length),
                costMs: String(Date.now() - _apiStart),
            });
        }
        return response.data;
    } catch (err: any) {
        TelemetryService.sendTelemetryErrorEvent('api.pushTestCase.exception', {
            totalRows: String(data.length),
            errorMessage: String(err?.message || String(err)).slice(0, 500),
            stackHead: stackHead(err),
        });
        // 推送接口超时（90 秒）专属话术：超时不代表后端任务已终止，
        // 需引导用户稍后到 TMS 确认结果，并建议分批推送以降低单次请求耗时。
        const msg = String(err?.message || String(err));
        if (/超时|timeout|ETIMEDOUT/i.test(msg)) {
            throw new Error(
                '推送案例超时（90 秒）未拿到推送结果。推送任务未终止（可能仍在 TMS 后台执行），'
                + '请稍后到 TMS 平台查看案例是否推送成功；如需重试，可在案例编辑器中分批推送。'
            );
        }
        throw err;
    }
}

/**
 * 删除测试案例（线上）。
 *
 * 后端契约：DELETE ${apiBaseUrl}/api/v1/delete-testAgent-case
 *   Body: { testTaskNo, subTestTaskId, sourceIds, operationUser }
 *
 * @param taskInfo  必填，从文件路径解析得到的任务信息
 *                  { testTaskNo, subTestTaskId }
 * @param sourceIds 必填，待删除案例的 testcase_id 列表（对应后端入参 sourceIds: List<string>）
 *
 * 入参映射：
 *   - testTaskNo    → testTaskNo
 *   - subTestTaskId → subTestTaskId
 *   - sourceIds     → sourceIds（每个元素即案例的 testcase_id 字段值）
 *   - operationUser → "姓名/工号"，由配置 userName / userId 拼接（后端要求该格式）
 *
 * 出参与推送接口（pushTestCase）保持一致：
 *   - 外层：returnCode / errorMsg / body
 *   - body[]：{ data, sourceId, type }，type 取值：
 *       '1' 成功（sourceId 真实存在并已删除）
 *       '2' 失败（调用方放入 failed，本地保留可重试）
 *       '3' sourceId 不存在 —— 仍视为删除成功，本地同样清理，
 *           但汇总口径上需与 type=1 区分（见 deletedRowsStore.SyncDeletedResult）
 *
 * @returns 后端原始响应（ApiResponse），由调用方解析 body 逐条结果。
 */
export async function deleteTestCase(
    context: vscode.ExtensionContext,
    taskInfo: { testTaskNo: string; subTestTaskId: string },
    sourceIds: string[],
): Promise<ApiResponse> {
    const url = `${await getApiBaseUrl(context)}/api/v1/delete-testAgent-case`;
    const appConfig = await readConfig(context);
    // operationUser：后端要求「姓名/工号」格式（如 "张三/801234"）
    const operationUser = (appConfig.userName || appConfig.userId)
        ? `${appConfig.userName || ''}/${appConfig.userId || ''}`
        : '';
    const body = {
        testTaskNo: taskInfo.testTaskNo,
        subTestTaskId: taskInfo.subTestTaskId,
        sourceIds: Array.isArray(sourceIds) ? sourceIds : [],
        operationUser,
    };

    const headers = await buildHeaders(context);
    const safeHeaders = maskSensitiveHeaders(headers);
    console.log('[删除案例][请求] ───────────────────────────────');
    console.log('[删除案例][请求] 时间:', _ts());
    console.log('[删除案例][请求] DELETE', url);
    console.log('[删除案例][请求] headers:', JSON.stringify(safeHeaders, null, 2));
    console.log('[删除案例][请求] body  :', JSON.stringify(body, null, 2));

    const _apiStart = Date.now();
    try {
        // 真实删除接口按批量写语义放宽超时（下限保护，与 pushTestCase 同款策略）：
        // 取 max(90s, app-config 配置值)，避免被较小的通用 requestTimeoutMs 覆盖，
        // 从而降低"后端已删除但客户端判定超时失败"的不一致风险。
        const deleteTimeout = Math.max(DELETE_CASE_DEFAULT_TIMEOUT, appConfig?.requestTimeoutMs || 0);
        const response = await makeRequest<ApiResponse>('DELETE', url, headers, JSON.stringify(body), deleteTimeout);
        const _costMs = String(Date.now() - _apiStart);
        console.log('[删除案例][响应] 时间:', _ts(), 'status=', response.status,
            'returnCode=', (response.data as any)?.returnCode,
            'errorMsg=', (response.data as any)?.errorMsg || '', '耗时(ms):', _costMs);
        console.log('[删除案例][响应] body  :', JSON.stringify(response.data, null, 2));

        maybeReportAuthFailure(response.status, 'deleteTestCase');
        const _rc = (response.data as any)?.returnCode || '';
        if (_rc === 'SUC0000') {
            TelemetryService.sendTelemetryEvent('api.deleteTestCase.ok', {
                httpStatus: String(response.status),
                totalRows: String(sourceIds.length),
                costMs: _costMs,
                // 已删除案例 testcase_id 明细（与全场景埋点字段命名保持一致，含超长截断保护）
                ...telemetryTsIdListProps({ deletedTestcaseIds: sourceIds }),
            });
        } else {
            TelemetryService.sendTelemetryErrorEvent('api.deleteTestCase.fail', {
                httpStatus: String(response.status),
                returnCode: _rc,
                totalRows: String(sourceIds.length),
                costMs: _costMs,
            });
        }
        return response.data;
    } catch (err: any) {
        console.error('[删除案例][异常] 时间:', _ts(), 'error=', String(err?.message || String(err)), err);
        TelemetryService.sendTelemetryErrorEvent('api.deleteTestCase.exception', {
            totalRows: String(sourceIds.length),
            errorMessage: String(err?.message || String(err)).slice(0, 500),
            stackHead: stackHead(err),
        });
        throw err;
    }
}

/**
 * 删除确认（线上预检）——在真正调用删除接口之前，先问一次后端：
 * 这些案例里哪些会连带删除「执行 / 缺陷」关联关系，需要用户二次确认。
 *
 * 后端契约：POST ${apiBaseUrl}/api/v1/delete-testAgent-case-confirm
 *   Body: { testTaskNo, subTestTaskId, sourceIds, operationUser }
 *
 * @param taskInfo  必填，{ testTaskNo, subTestTaskId }
 * @param sourceIds 必填，待确认案例的 testcase_id 列表
 *
 * 出参 body[]：{ sourceId, type, data: Array<{ sourceId, testCaseNo, testCaseName, hasExec, hasBug, sourceType }> }
 *   type: 1 允许删除（无执行/缺陷关联）
 *         2 需要确认后删除（data 中每条 hasExec / hasBug 至少一个为 'Y'；一个 sourceId 可对应多条）
 *         3 案例不存在
 *   data 每项含 sourceType：案例来源
 *
 * 失败语义：本接口仅用于「提示增强」，因此**任何异常都不应阻断删除主流程**。
 *   调用方应在 catch 中降级为「不展示关联表格、按原有简单确认继续」。
 */
export interface ConfirmDeleteCaseItem {
    sourceId: string;
    /** 1 允许删除 / 2 需要确认后删除 / 3 案例不存在 */
    type: number;
    data?: Array<{
        sourceId?: string;
        testCaseNo?: string;
        testCaseName?: string;
        /** 是否存在执行关联：'Y' 存在 / 'N' 不存在 */
        hasExec?: string;
        /** 是否存在缺陷关联：'Y' 存在 / 'N' 不存在 */
        hasBug?: string;
        /** 案例来源 */
        sourceType?: string;
    }>;
}

export async function confirmDeleteTestCase(
    context: vscode.ExtensionContext,
    taskInfo: { testTaskNo: string; subTestTaskId: string },
    sourceIds: string[],
): Promise<ApiResponse> {
    const url = `${await getApiBaseUrl(context)}/api/v1/delete-testAgent-case-confirm`;
    const appConfig = await readConfig(context);
    const operationUser = (appConfig.userName || appConfig.userId)
        ? `${appConfig.userName || ''}/${appConfig.userId || ''}`
        : '';
    // MBT 案例线上 sourceId 已去 MBT 前缀，删除确认请求同样去前缀；
    // 调用方仍用本地原始 tsId，响应回显由各自链路反查回本地值（与删除同步口径一致）。
    const requestSourceIds = (Array.isArray(sourceIds) ? sourceIds : []).map(normalizeSourceId);
    const body = {
        testTaskNo: taskInfo.testTaskNo,
        subTestTaskId: taskInfo.subTestTaskId,
        sourceIds: requestSourceIds,
        operationUser,
    };

    const headers = await buildHeaders(context);
    console.log('[删除确认][请求] 时间:', _ts(), 'POST', url, 'sourceIds=', JSON.stringify(body.sourceIds));

    const _apiStart = Date.now();
    try {
        // 确认接口按批量查询语义放宽超时（下限保护，与 pushTestCase 同款策略）：
        // 取 max(90s, app-config 配置值)，避免被较小的通用 requestTimeoutMs 覆盖。
        const confirmTimeout = Math.max(CONFIRM_DELETE_DEFAULT_TIMEOUT, appConfig?.requestTimeoutMs || 0);
        const response = await makeRequest<ApiResponse>('POST', url, headers, JSON.stringify(body), confirmTimeout);
        const _costMs = String(Date.now() - _apiStart);
        console.log('[删除确认][响应] 时间:', _ts(), 'status=', response.status,
            'returnCode=', (response.data as any)?.returnCode,
            'errorMsg=', (response.data as any)?.errorMsg || '', '耗时(ms):', _costMs);
        console.log('[删除确认][响应] body  :', JSON.stringify(response.data, null, 2));
        maybeReportAuthFailure(response.status, 'confirmDeleteTestCase');
        const _rc = (response.data as any)?.returnCode || '';
        if (_rc === 'SUC0000') {
            TelemetryService.sendTelemetryEvent('api.confirmDeleteTestCase.ok', {
                httpStatus: String(response.status),
                totalRows: String(sourceIds.length),
                costMs: _costMs,
            });
        } else {
            TelemetryService.sendTelemetryErrorEvent('api.confirmDeleteTestCase.fail', {
                httpStatus: String(response.status),
                returnCode: _rc,
                totalRows: String(sourceIds.length),
                costMs: _costMs,
            });
        }
        return response.data;
    } catch (err: any) {
        console.error('[删除确认][异常] 时间:', _ts(), 'error=', String(err?.message || String(err)), err);
        TelemetryService.sendTelemetryErrorEvent('api.confirmDeleteTestCase.exception', {
            totalRows: String(sourceIds.length),
            errorMessage: String(err?.message || String(err)).slice(0, 500),
            stackHead: stackHead(err),
        });
        throw err;
    }
}

/**
 * 当响应状态码为 401/403 时，上报一次鉴权失效事件。
 * 用于运营侧观察：登录态过期 / token 失效 / 权限被收回 的整体趋势。
 */
function maybeReportAuthFailure(httpStatus: number, api: string): void {
    if (httpStatus === 401 || httpStatus === 403) {
        TelemetryService.sendTelemetryErrorEvent('api.auth.unauthorized', { api, httpStatus: String(httpStatus) });
    }
}

/** 对日志输出的请求头做脱敏，避免泄漏 token / 签名 */
function maskSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
    const SENSITIVE = ['Authorization', 'X-Signature'];
    const masked: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        if (SENSITIVE.some(s => s.toLowerCase() === k.toLowerCase())) {
            masked[k] = v ? `${v.slice(0, 6)}***(len=${v.length})` : '';
        } else {
            masked[k] = v;
        }
    }
    return masked;
}