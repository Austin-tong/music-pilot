import { z } from 'zod';

/** 滚动锚点窗口大小：默认保存最近 5 首曲目 ID，删歌时仍可命中后续锚点避免历史回灌。 */
export const DEFAULT_QQ_ANCHOR_WINDOW_SIZE = 5;

/**
 * QQ 音乐持久化凭据结构（加密存储于 platform_accounts.encrypted_credentials）。
 * 严禁将 cookie / qmKeyst 原文写入日志、错误消息或 HTTP 响应。
 */
export const qqCredentialsSchema = z.object({
  uin: z.string().trim().min(1),
  qmKeyst: z.string().trim().min(1),
  cookie: z.string().trim().min(1),
  platformUserId: z.string().trim().min(1).optional(),
  nickname: z.string().trim().optional(),
  expiresAt: z.number().int().positive().nullable().optional()
});

export type QqCredentials = z.infer<typeof qqCredentialsSchema>;

export const qqBaselineCursorSchema = z.object({
  mode: z.literal('baseline'),
  /** 兼容单锚点字段：最新一条喜爱曲目 ID */
  anchorTrackId: z.string().nullable(),
  /** 滚动锚点窗口：最近 Top N 首曲目 ID（取消最新曲目仍能命中窗口内后续曲目） */
  anchorTrackIds: z.array(z.string().min(1)).optional(),
  /** 可选的上游曲目总数快照 */
  totalSongs: z.number().int().nonnegative().nullable().default(null),
  establishedAt: z.number().int().nonnegative()
});

export type QqBaselineCursor = z.infer<typeof qqBaselineCursorSchema>;

/**
 * 规范化 QQ 音乐 uin（剥离常见的 o/O 前缀与前导 0）。
 */
export function normalizeQqUin(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^[oO]+/, '').replace(/^0+/, '');
  if (stripped.length > 0) {
    return stripped;
  }
  return /^\d+$/.test(trimmed) ? '0' : trimmed;
}

/**
 * 从 Cookie 头中提取 QQ 音乐关键字段（uin / qm_keyst / qqmusic_key）。
 */
export function extractQqCookieFields(cookieHeader: string): {
  uin: string | null;
  qmKeyst: string | null;
} {
  let uin: string | null = null;
  let pUin: string | null = null;
  let wxUin: string | null = null;
  let qmKeyst: string | null = null;
  let qqmusicKey: string | null = null;

  for (const rawPart of cookieHeader.split(';')) {
    const part = rawPart.trim();
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim().toLowerCase();
    const value = part.slice(eqIndex + 1).trim();
    if (!value) {
      continue;
    }
    if (name === 'uin') {
      uin = normalizeQqUin(value);
    } else if (name === 'p_uin') {
      pUin = normalizeQqUin(value);
    } else if (name === 'wxuin') {
      wxUin = normalizeQqUin(value);
    } else if (name === 'qm_keyst') {
      qmKeyst = value;
    } else if (name === 'qqmusic_key') {
      qqmusicKey = value;
    }
  }

  return {
    uin: uin ?? pUin ?? wxUin,
    qmKeyst: qmKeyst ?? qqmusicKey
  };
}

/**
 * 组装用于请求头的 Cookie 字符串，确保包含规范化的 uin 与 qm_keyst。
 */
export function buildQqCookieString(input: {
  uin: string;
  qmKeyst: string;
  cookie?: string;
}): string {
  const jar = new Map<string, string>();
  if (input.cookie) {
    for (const rawPart of input.cookie.split(';')) {
      const part = rawPart.trim();
      const eqIndex = part.indexOf('=');
      if (eqIndex <= 0) {
        continue;
      }
      const key = part.slice(0, eqIndex).trim();
      const val = part.slice(eqIndex + 1).trim();
      if (key && val) {
        jar.set(key, val);
      }
    }
  }

  const normalizedUin = normalizeQqUin(input.uin);
  if (!jar.has('uin')) {
    jar.set('uin', normalizedUin);
  }
  if (!jar.has('qm_keyst') && !jar.has('qqmusic_key')) {
    jar.set('qm_keyst', input.qmKeyst);
  }
  return formatCookieJar(jar);
}

/**
 * 将持久化 JSON 字符串解析为强类型 QQ 音乐凭据。
 * 失败时仅返回 null，绝不泄露原文。
 */
export function parseQqCredentials(raw: string): QqCredentials | null {
  try {
    const parsedJson: unknown = JSON.parse(raw);
    const result = qqCredentialsSchema.safeParse(parsedJson);
    if (!result.success) {
      return null;
    }
    return result.data;
  } catch {
    return null;
  }
}

/**
 * 序列化 QQ 音乐凭据，供 VaultStore 加密落盘。
 */
export function serializeQqCredentials(credentials: QqCredentials): string {
  return JSON.stringify(qqCredentialsSchema.parse(credentials));
}

/**
 * 解析游标：
 * - 仅当 JSON.parse 结果为非 null 普通对象且符合游标 Schema 时按 JSON 游标处理；
 * - 纯文本游标兼容视为单 ID 锚点。
 */
export function parseQqBaselineCursor(cursor: string | null): QqBaselineCursor | null {
  if (!cursor || cursor.trim().length === 0) {
    return null;
  }
  const trimmed = cursor.trim();
  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    if (parsedJson !== null && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const result = qqBaselineCursorSchema.safeParse(parsedJson);
      return result.success ? result.data : null;
    }
  } catch {
    // 非 JSON 字符串按旧纯文本锚点兼容处理
  }

  return {
    mode: 'baseline',
    anchorTrackId: trimmed,
    anchorTrackIds: [trimmed],
    totalSongs: null,
    establishedAt: 0
  };
}

/**
 * 提取游标中的锚点集合（同时兼容 anchorTrackIds 窗口与单个 anchorTrackId）。
 */
export function getQqBaselineAnchorSet(baseline: QqBaselineCursor): Set<string> {
  const set = new Set<string>();
  if (baseline.anchorTrackIds) {
    for (const id of baseline.anchorTrackIds) {
      const trimmed = id.trim();
      if (trimmed.length > 0) {
        set.add(trimmed);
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
export function serializeQqBaselineCursor(
  anchorTrackId: string | null,
  anchorTrackIds?: string[],
  totalSongs: number | null = null,
  now: number = Date.now(),
  windowSize: number = DEFAULT_QQ_ANCHOR_WINDOW_SIZE
): string {
  const boundedWindow = Math.max(1, Math.min(windowSize, 20));
  const normalizedIds: string[] = [];
  const seen = new Set<string>();

  if (anchorTrackIds) {
    for (const id of anchorTrackIds) {
      const trimmed = id.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        normalizedIds.push(trimmed);
        if (normalizedIds.length >= boundedWindow) {
          break;
        }
      }
    }
  }

  if (anchorTrackId && anchorTrackId.trim().length > 0 && !seen.has(anchorTrackId.trim())) {
    normalizedIds.unshift(anchorTrackId.trim());
    if (normalizedIds.length > boundedWindow) {
      normalizedIds.length = boundedWindow;
    }
  }

  const payload: QqBaselineCursor = {
    mode: 'baseline',
    anchorTrackId: normalizedIds[0] ?? anchorTrackId ?? null,
    anchorTrackIds: normalizedIds.length > 0 ? normalizedIds : undefined,
    totalSongs,
    establishedAt: now
  };
  return JSON.stringify(payload);
}

/**
 * 收集 Set-Cookie 头到 Cookie Map（仅保留目标域名或 qq.com 子域有效项）。
 */
export function applyQqSetCookieHeaders(
  jar: Map<string, string>,
  setCookies: string[],
  hopUrl: URL,
  baseHost: string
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
    for (let i = 1; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg) {
        continue;
      }
      const lower = seg.toLowerCase();
      if (lower.startsWith('domain=')) {
        domainAttr = lower.slice('domain='.length).trim().replace(/^\./, '');
      }
    }

    const allowed = isSameHost
      ? domainAttr === null ||
        domainAttr === baseHost ||
        domainAttr === 'qq.com' ||
        domainAttr === 'y.qq.com'
      : (domainAttr === 'qq.com' || domainAttr === 'y.qq.com') &&
        (hopUrl.hostname === domainAttr || hopUrl.hostname.endsWith(`.${domainAttr}`));

    if (!allowed) {
      continue;
    }

    if (value.length === 0) {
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
 * 兼容 Node fetch Headers.getSetCookie() 与简单 mock Headers 对象。
 */
export function readSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof maybeGetSetCookie.getSetCookie === 'function') {
    return maybeGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}
