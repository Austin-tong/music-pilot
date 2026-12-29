import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** 滚动锚点窗口大小：保存最近 Top 20 首曲目 ID，取消最新第 1 首仍可命中第 2..20 首不误导历史 */
export const DEFAULT_ANCHOR_WINDOW_SIZE = 20;
export const DEFAULT_QISHUI_DEVICE_FILE_NAME = 'qishui-device.json';

const DEVICE_ID_RE = /^[1-9]\d{15}$/;
const INSTALL_ID_RE = /^[1-9]\d{14}$/;
const MS_TOKEN_RE = /^[0-9a-f]{88}==$/;
const VERIFY_PORTRAIT_ID_RE = /^[1-9]\d{7}-[1-9]\d{3}-[1-9]\d{3}-[1-9]\d{3}-[1-9]\d{10}\.login$/;

/**
 * 汽水音乐持久化凭据结构（加密存储于 platform_accounts.encrypted_credentials）。
 * 严禁将 sessionid / cookie 原文写入日志、错误消息或 HTTP 响应。
 */
export const qishuiDeviceIdentitySchema = z.object({
  deviceId: z.string().trim().min(1),
  installId: z.string().trim().min(1),
  aid: z.string().trim().min(1).default('386088'),
  msToken: z.string().trim().regex(MS_TOKEN_RE).optional(),
  verifyPortraitId: z.string().trim().regex(VERIFY_PORTRAIT_ID_RE).optional()
});

/**
 * 严格本机设备指纹持久化 Schema：用于校验 `<dataDir>/qishui-device.json`。
 * 任一字段缺失或格式非法时整份重建。
 */
export const strictQishuiDeviceIdentitySchema = z.object({
  deviceId: z.string().trim().regex(DEVICE_ID_RE),
  installId: z.string().trim().regex(INSTALL_ID_RE),
  aid: z.literal('386088'),
  msToken: z.string().trim().regex(MS_TOKEN_RE),
  verifyPortraitId: z.string().trim().regex(VERIFY_PORTRAIT_ID_RE)
});

export type QishuiDeviceIdentity = z.infer<typeof qishuiDeviceIdentitySchema>;

export const qishuiCredentialsSchema = z.object({
  sessionId: z.string().trim().min(1),
  cookie: z.string().trim().min(1),
  platformUserId: z.string().trim().min(1).optional(),
  nickname: z.string().trim().optional(),
  device: qishuiDeviceIdentitySchema,
  expiresAt: z.number().int().positive().nullable().optional()
});

export type QishuiCredentials = z.infer<typeof qishuiCredentialsSchema>;

export const qishuiBaselineCursorSchema = z.object({
  mode: z.literal('baseline'),
  /** 兼容单锚点字段：最新一条喜爱曲目 ID */
  anchorTrackId: z.string().nullable(),
  /** 滚动锚点窗口：最近 Top N 首曲目 ID（取消最新第 1 首仍能命中窗口内后续曲目） */
  anchorTrackIds: z.array(z.string().min(1)).optional(),
  /** 可选的服务端分页游标 */
  serverCursor: z.string().nullable().default(null),
  /** 增量续扫期间外层仍是上次完整基线，旧版游标不含此字段。 */
  scan: z.object({
    /** 空串表示从首页重建旧版的循环检测路径，仍保留已投递的去重信息。 */
    next: z.string(),
    head: z.array(z.string().min(1)).max(DEFAULT_ANCHOR_WINDOW_SIZE),
    recentIds: z.array(z.string().min(1)).max(100),
    /** 记录扫描起点附近的分页入口，跨批也能在回跳边上停止。旧断点无此字段。 */
    firstCursors: z.array(z.string().min(1)).max(20).optional(),
    recentCursors: z.array(z.string().min(1)).max(20),
    checkpoint: z.string(),
    distance: z.number().int().nonnegative(),
    interval: z.number().int().positive()
  }).optional(),
  establishedAt: z.number().int().nonnegative()
});

export type QishuiBaselineCursor = z.infer<typeof qishuiBaselineCursorSchema>;

/**
 * 生成安全的设备身份标识（含 PC 护照风控指纹：16 位 deviceId、15 位 installId、
 * 88 位十六进制+== 的 msToken、以及 *.login 格式的 verifyPortraitId）。
 */
export function generateDeviceIdentity(
  randomDigits: (len: number) => string = defaultRandomDigits,
  randomHex: (byteLen: number) => string = defaultRandomHex
): QishuiDeviceIdentity {
  const verifyPortraitId = `${randomDigits(8)}-${randomDigits(4)}-${randomDigits(4)}-${randomDigits(4)}-${randomDigits(11)}.login`;
  return {
    deviceId: randomDigits(16),
    installId: randomDigits(15),
    aid: '386088',
    msToken: `${randomHex(44)}==`,
    verifyPortraitId
  };
}

export function isQishuiDeviceIdentity(value: unknown): value is QishuiDeviceIdentity {
  return strictQishuiDeviceIdentitySchema.safeParse(value).success;
}

/**
 * 读取或重建持久化本机汽水设备身份（`<dataDir>/qishui-device.json`，权限 0600）。
 * 读入时严格正则校验全部字段，格式无效或缺失则整份重建覆盖。
 */
export function loadOrCreateQishuiDeviceIdentity(dataDir: string): QishuiDeviceIdentity {
  const filePath = join(dataDir, DEFAULT_QISHUI_DEVICE_FILE_NAME);
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsedJson: unknown = JSON.parse(raw);
      const validated = strictQishuiDeviceIdentitySchema.safeParse(parsedJson);
      if (validated.success) {
        try {
          if ((statSync(filePath).mode & 0o777) !== 0o600) {
            chmodSync(filePath, 0o600);
          }
        } catch {
          // 非 POSIX 文件系统忽略 chmod
        }
        return validated.data;
      }
    } catch {
      // 文件损坏或不可解析时整份重建
    }
  }

  const created = generateDeviceIdentity();
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(filePath, JSON.stringify(created, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // 非 POSIX 文件系统忽略 chmod
  }
  return created;
}

function defaultRandomHex(byteLen: number): string {
  return randomBytes(byteLen).toString('hex');
}

function defaultRandomDigits(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let result = '';
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[i] ?? 0;
    const digit = i === 0 ? (byte % 9) + 1 : byte % 10;
    result += String(digit);
  }
  return result;
}

/**
 * 从 Cookie 头中提取 sessionid（不区分常见键名大小写）。
 */
export function extractSessionIdFromCookie(cookieHeader: string): string | null {
  const parts = cookieHeader.split(';');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (
      (name === 'sessionid' ||
        name === 'sessionid_ss' ||
        name === 'sid_guard' ||
        name === 'sid_tt') &&
      value.length > 0
    ) {
      return value;
    }
  }
  return null;
}

/**
 * 将持久化 JSON 字符串解析为强类型汽水凭据。
 * 失败时仅返回 null，不泄露原文。
 */
export function parseQishuiCredentials(raw: string): QishuiCredentials | null {
  try {
    const parsedJson: unknown = JSON.parse(raw);
    const result = qishuiCredentialsSchema.safeParse(parsedJson);
    if (result.success) {
      return result.data;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 序列化汽水凭据，供 VaultStore 加密落盘。
 */
export function serializeQishuiCredentials(credentials: QishuiCredentials): string {
  return JSON.stringify(qishuiCredentialsSchema.parse(credentials));
}

/**
 * 解析游标：
 * - 仅当 JSON.parse 结果为非 null 普通对象且符合游标 Schema 时才按 JSON 游标处理；
 * - 纯数字字符串（如 "12"）或旧纯字符串锚点兼容视为单 ID 锚点。
 */
export function parseBaselineCursor(cursor: string | null): QishuiBaselineCursor | null {
  if (!cursor || cursor.trim().length === 0) {
    return null;
  }
  const trimmed = cursor.trim();
  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    if (parsedJson !== null && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const result = qishuiBaselineCursorSchema.safeParse(parsedJson);
      if (result.success) {
        return result.data;
      }
      return null;
    }
  } catch {
    // 非 JSON 字符串按旧纯文本锚点兼容处理
  }

  return {
    mode: 'baseline',
    anchorTrackId: trimmed,
    anchorTrackIds: [trimmed],
    serverCursor: null,
    establishedAt: 0
  };
}

/**
 * 提取游标中的锚点集合（同时兼容 anchorTrackIds 窗口与单个 anchorTrackId）。
 */
export function getBaselineAnchorSet(baseline: QishuiBaselineCursor): Set<string> {
  const set = new Set<string>();
  if (baseline.anchorTrackIds) {
    for (const id of baseline.anchorTrackIds) {
      if (id.trim().length > 0) {
        set.add(id.trim());
      }
    }
  }
  if (baseline.anchorTrackId && baseline.anchorTrackId.trim().length > 0) {
    set.add(baseline.anchorTrackId.trim());
  }
  return set;
}

/**
 * 序列化滚动锚点窗口游标。
 */
export function serializeBaselineCursor(
  anchorTrackId: string | null,
  serverCursor: string | null = null,
  now: number = Date.now(),
  anchorTrackIds?: string[]
): string {
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  if (anchorTrackIds) {
    for (const id of anchorTrackIds) {
      const trimmed = id.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        normalizedIds.push(trimmed);
        if (normalizedIds.length >= DEFAULT_ANCHOR_WINDOW_SIZE) {
          break;
        }
      }
    }
  }
  if (anchorTrackId && anchorTrackId.trim().length > 0 && !seen.has(anchorTrackId.trim())) {
    normalizedIds.unshift(anchorTrackId.trim());
    if (normalizedIds.length > DEFAULT_ANCHOR_WINDOW_SIZE) {
      normalizedIds.length = DEFAULT_ANCHOR_WINDOW_SIZE;
    }
  }

  const payload: QishuiBaselineCursor = {
    mode: 'baseline',
    anchorTrackId: normalizedIds[0] ?? anchorTrackId ?? null,
    anchorTrackIds: normalizedIds.length > 0 ? normalizedIds : undefined,
    serverCursor,
    establishedAt: now
  };
  return JSON.stringify(payload);
}

function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * 汽水上游常见 Set-Cookie 罐子解析：
 * 只保留对目标域名有效的 Cookie 键值，支持 3xx/404 响应头捕获 sessionid；
 * 支持属性等号两侧空白与 Max-Age/Expires 撤销删除。
 */
export function applySetCookieHeaders(
  jar: Map<string, string>,
  setCookies: string[],
  hopUrl: URL,
  baseHost: string,
  nowMs: number = Date.now()
): void {
  const isSameHost = hopUrl.hostname === baseHost;
  for (const header of setCookies) {
    const segments = header.split(';').map((s) => s.trim());
    const pair = segments[0];
    if (!pair) {
      continue;
    }
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIndex).trim();
    const value = pair.slice(eqIndex + 1).trim();
    if (!name) {
      continue;
    }

    let domainAttr: string | null = null;
    let maxAge: number | null = null;
    let expiresAt: number | null = null;
    for (let i = 1; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg) {
        continue;
      }
      const attrEq = seg.indexOf('=');
      const attrKey = (attrEq < 0 ? seg : seg.slice(0, attrEq)).trim().toLowerCase();
      const attrVal = attrEq < 0 ? '' : seg.slice(attrEq + 1).trim();
      if (attrKey === 'domain' && attrVal !== '') {
        domainAttr = attrVal.toLowerCase().replace(/^\./, '');
      } else if (attrKey === 'max-age' && /^-?\d+$/.test(attrVal)) {
        maxAge = Number(attrVal);
      } else if (attrKey === 'expires' && attrVal !== '') {
        const parsed = Date.parse(attrVal);
        if (!Number.isNaN(parsed)) {
          expiresAt = parsed;
        }
      }
    }

    if (domainAttr !== null && !domainMatches(hopUrl.hostname, domainAttr)) {
      continue;
    }

    const allowed = isSameHost
      ? domainAttr === null ||
        domainAttr === baseHost ||
        domainAttr === 'qishui.com'
      : domainAttr === 'qishui.com' && hopUrl.hostname.endsWith('.qishui.com');

    if (!allowed) {
      continue;
    }

    const expired = maxAge !== null ? maxAge <= 0 : expiresAt !== null && expiresAt <= nowMs;
    if (expired || value.length === 0) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

export function formatCookieJar(jar: Map<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of jar.entries()) {
    parts.push(`${k}=${v}`);
  }
  return parts.join('; ');
}

export function parseRetryAfterMs(headerValue: string | null, defaultMs: number): number {
  if (!headerValue) {
    return defaultMs;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(1_000, Math.round(seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(1_000, dateMs - Date.now());
  }
  return defaultMs;
}

/**
 * 兼容 Node fetch Headers.getSetCookie() 与简单 mock headers 对象。
 */
export function readSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof maybeGetSetCookie.getSetCookie === 'function') {
    return maybeGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}
