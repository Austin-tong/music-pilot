import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthExpiredError,
  RateLimitedError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  DEFAULT_MIN_POLL_INTERVAL_MS,
  DEFAULT_QISHUI_DEVICE_FILE_NAME,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  QISHUI_CLIENT_VERSION_CODE,
  QISHUI_DEVICE_PLATFORM,
  QISHUI_PASSPORT_JSSDK_VERSION,
  QISHUI_PASSPORT_USER_AGENT,
  QishuiQrLoginClient,
  QishuiSourceAdapter,
  generateDeviceIdentity,
  loadOrCreateQishuiDeviceIdentity,
  parseBaselineCursor,
  serializeBaselineCursor,
  serializeQishuiCredentials,
  strictQishuiDeviceIdentitySchema
} from '../index.js';

const SECRET_SESSION_ID = 'super_secret_qishui_session_99999';
const SECRET_COOKIE = `sessionid=${SECRET_SESSION_ID}; sid_tt=secret_sid_tt_value`;

function makeAccount(
  credentials: string,
  cursor: string | null = null
): DecryptedPlatformAccount {
  return {
    id: 'acc-qishui-1',
    userId: 'user-1',
    platform: 'qishui',
    status: 'connected',
    credentials,
    cursor,
    lastVerifiedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
}

describe('QishuiQrLoginClient', () => {
  it('覆盖扫码状态机：待扫 -> 已扫 -> 302 跳转 404 捕获 sessionid -> 复用设备身份', async () => {
    let nowMs = 1_700_000_000_000;
    const device = generateDeviceIdentity((len) => '1234567890123456789'.slice(0, len));
    const seenDeviceIds: string[] = [];

    const responses = [
      // 1. get_qrcode
      () =>
        new Response(
          JSON.stringify({
            message: 'success',
            data: {
              error_code: 0,
              token: 'qr-token-abc',
              qrcode_index_url: 'https://api.qishui.com/qr/abc',
              expire_time: Math.floor((nowMs + 180_000) / 1000),
              is_frontier: true
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
      // 2. waiting
      () =>
        new Response(
          JSON.stringify({
            message: 'success',
            data: { error_code: 0, status: 'new' }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
      // 3. scanned
      () =>
        new Response(
          JSON.stringify({
            message: 'success',
            data: { error_code: 0, status: 'scanned' }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
      // 4. confirmed with redirect_url
      () =>
        new Response(
          JSON.stringify({
            message: 'success',
            data: {
              error_code: 0,
              status: 'confirmed',
              redirect_url: 'https://api.qishui.com/passport/callback?ticket=ok'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
      // 5. redirect 302 hop
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://api.qishui.com/',
            'set-cookie': `sessionid=${SECRET_SESSION_ID}; Domain=qishui.com; Path=/; HttpOnly`
          }
        }),
      // 6. final hop returns 404 (must NOT lose captured cookie)
      () => new Response('Not Found', { status: 404 })
    ];

    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const devId = url.searchParams.get('device_id');
      if (devId) {
        seenDeviceIds.push(devId);
      }
      const next = responses.shift();
      if (!next) {
        return Promise.reject(new Error(`Unexpected fetch: ${url.toString()}`));
      }
      return Promise.resolve(next());
    }) as unknown as typeof fetch;

    const client = new QishuiQrLoginClient({
      fetchImpl,
      deviceIdentity: device,
      now: () => nowMs
    });

    const session = await client.startQrLogin();
    expect(session.token).toBe('qr-token-abc');
    expect(session.qrUrl).toBe('https://api.qishui.com/qr/abc');
    expect(session.device.deviceId).toBe(device.deviceId);

    const waiting = await client.pollQrLogin(session);
    expect(waiting.status).toBe('waiting');

    // 最小轮询间隔内不发上游请求，且 cooling 必须为 false（非上游限流）
    expect(DEFAULT_MIN_POLL_INTERVAL_MS).toBe(4_000);
    nowMs += 2_000;
    const throttled = await client.pollQrLogin(session);
    expect(throttled.status).toBe('waiting');
    if (throttled.status === 'waiting') {
      expect(throttled.cooling).toBe(false);
      expect(throttled.retryAfterMs).toBe(DEFAULT_MIN_POLL_INTERVAL_MS - 2_000);
    }

    nowMs += DEFAULT_MIN_POLL_INTERVAL_MS;
    const scanned = await client.pollQrLogin(session);
    expect(scanned.status).toBe('scanned');

    nowMs += DEFAULT_MIN_POLL_INTERVAL_MS;
    const confirmed = await client.pollQrLogin(session);
    expect(confirmed.status).toBe('confirmed');
    if (confirmed.status === 'confirmed') {
      expect(confirmed.credentials.sessionId).toBe(SECRET_SESSION_ID);
      expect(confirmed.credentials.device.deviceId).toBe(device.deviceId);
    }

    expect(seenDeviceIds.every((id) => id === device.deviceId)).toBe(true);
  });

  it('遇到 error_code=7 进入冷却窗口，遇到 error_code=2046 返回明确失败', async () => {
    let nowMs = 1_700_000_000_000;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: 'success',
            data: { error_code: 0, token: 'tok-cooldown', is_frontier: false }
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: 'error',
            data: { error_code: 7 }
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: 'error',
            data: { error_code: 2046 }
          }),
          { status: 200 }
        )
      ) as unknown as typeof fetch;

    const client = new QishuiQrLoginClient({
      fetchImpl,
      now: () => nowMs
    });

    const session = await client.startQrLogin();
    const rateLimited = await client.pollQrLogin(session);
    expect(rateLimited.status).toBe('waiting');
    if (rateLimited.status === 'waiting') {
      expect(rateLimited.cooling).toBe(true);
      expect(rateLimited.retryAfterMs).toBe(DEFAULT_RATE_LIMIT_COOLDOWN_MS);
    }

    // 冷却期内不再请求上游
    nowMs += 10_000;
    const stillCooling = await client.pollQrLogin(session);
    expect(stillCooling.status).toBe('waiting');
    expect((fetchImpl as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);

    // 冷却期结束后命中 2046
    nowMs += DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    const verifyRequired = await client.pollQrLogin(session);
    expect(verifyRequired.status).toBe('failed');
    expect(verifyRequired.message).toContain('2046');
    expect(verifyRequired.message).toContain('已固定本机设备指纹');
  });

  it('HTTP 429 触发限流冷却并返回 cooling: true', async () => {
    const nowMs = 1_700_000_000_000;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: 'success',
            data: { error_code: 0, token: 'tok-429', is_frontier: false }
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429 })) as unknown as typeof fetch;

    const client = new QishuiQrLoginClient({
      fetchImpl,
      now: () => nowMs
    });
    const session = await client.startQrLogin();
    const res = await client.pollQrLogin(session);
    expect(res.status).toBe('waiting');
    if (res.status === 'waiting') {
      expect(res.cooling).toBe(true);
      expect(res.retryAfterMs).toBe(DEFAULT_RATE_LIMIT_COOLDOWN_MS);
    }
  });

  it('设备身份持久化：0600 权限、严格正则校验、跨重启复用且损坏时整份重建', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'mp-qishui-device-'));
    try {
      const first = loadOrCreateQishuiDeviceIdentity(tempDir);
      expect(strictQishuiDeviceIdentitySchema.safeParse(first).success).toBe(true);

      const filePath = join(tempDir, DEFAULT_QISHUI_DEVICE_FILE_NAME);
      const mode = statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);

      // 再次读取返回同一套设备指纹，且若权限被放宽会自动收紧至 0600
      chmodSync(filePath, 0o644);
      expect(statSync(filePath).mode & 0o777).toBe(0o644);
      const second = loadOrCreateQishuiDeviceIdentity(tempDir);
      expect(second).toEqual(first);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);

      // 写入非法内容后自动整份重建
      writeFileSync(filePath, JSON.stringify({ deviceId: 'bad', installId: 'bad', aid: '386088' }), 'utf8');
      const rebuilt = loadOrCreateQishuiDeviceIdentity(tempDir);
      expect(strictQishuiDeviceIdentitySchema.safeParse(rebuilt).success).toBe(true);
      expect(rebuilt.deviceId).not.toBe('bad');
      expect((statSync(filePath).mode & 0o777)).toBe(0o600);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('回归 4031 & 2046 指纹：携带完整护照参数、verify-portrait、trace-id 与 POST x-ss-stub', async () => {
    const capturedUrls: URL[] = [];
    const capturedHeaders: Headers[] = [];
    const capturedBodies: Array<string | null> = [];
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      capturedUrls.push(
        new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      );
      capturedHeaders.push(new Headers(init?.headers));
      capturedBodies.push(typeof init?.body === 'string' ? init.body : null);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            message: 'success',
            data: {
              error_code: 0,
              token: 'tok-v352',
              is_frontier: false,
              qrcode_index_url: 'https://api.qishui.com/qr/v352'
            }
          }),
          { status: 200 }
        )
      );
    }) as unknown as typeof fetch;

    const client = new QishuiQrLoginClient({ fetchImpl, minPollIntervalMs: 0 });
    const session = await client.startQrLogin();
    expect(strictQishuiDeviceIdentitySchema.safeParse(session.device).success).toBe(true);
    await client.pollQrLogin(session);

    for (const [idx, u] of capturedUrls.entries()) {
      expect(u.searchParams.get('version_code')).toBe(QISHUI_CLIENT_VERSION_CODE);
      expect(u.searchParams.get('device_platform')).toBe(QISHUI_DEVICE_PLATFORM);
      expect(u.searchParams.get('passport_jssdk_version')).toBe(QISHUI_PASSPORT_JSSDK_VERSION);
      expect(u.searchParams.get('passport_jssdk_type')).toBe('normal');
      expect(u.searchParams.get('is_from_ttaccountsdk')).toBe('1');
      expect(u.searchParams.get('is_from_iesaccountsaas')).toBe('1');
      expect(u.searchParams.get('is_new_login')).toBe('1');
      expect(u.searchParams.get('aid')).toBe('386088');
      expect(u.searchParams.get('language')).toBe('zh');
      expect(u.searchParams.get('account_sdk_source')).toBe('web');
      expect(u.searchParams.get('p_js_v')).toBe('2.4.13');
      expect(u.searchParams.get('p_js_t')).toBe('pro');
      expect(u.searchParams.get('p_zt')).toBe('3.3.5');
      expect(u.searchParams.get('p_ver')).toBe('1.0.29');
      expect(u.searchParams.get('request_host')).toBe('app://resources');
      expect(u.searchParams.get('p_bd')).toBe('1.0.0.41');
      expect(u.searchParams.get('account_sdk_source_info')).toBe('00');
      expect(u.searchParams.get('msToken')).toBe(session.device.msToken);
      const bizTraceId = u.searchParams.get('biz_trace_id');
      expect(bizTraceId).toBeTruthy();
      expect(u.searchParams.get('did')).toBe(session.device.deviceId);
      expect(u.searchParams.get('iid')).toBe(session.device.installId);
      expect(capturedHeaders[idx]?.get('user-agent')).toBe(QISHUI_PASSPORT_USER_AGENT);
      expect(capturedHeaders[idx]?.get('x-tt-passport-verify-portrait')).toBe(
        session.device.verifyPortraitId
      );
      expect(capturedHeaders[idx]?.get('x-tt-passport-trace-id')).toBe(bizTraceId);
    }

    const pollBody = capturedBodies[1] ?? '';
    const expectedStub = createHash('md5').update(pollBody, 'utf8').digest('hex').toUpperCase();
    expect(capturedHeaders[1]?.get('x-ss-stub')).toBe(expectedStub);

    const errFetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            message: 'error',
            data: {
              error_code: 4031,
              description: `当前版本过低 sessionid=${SECRET_SESSION_ID}`
            }
          }),
          { status: 200 }
        )
      )
    ) as unknown as typeof fetch;

    const errClient = new QishuiQrLoginClient({ fetchImpl: errFetch });
    let capturedErr: unknown = null;
    try {
      await errClient.startQrLogin();
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(Error);
    expect((capturedErr as { code?: string }).code).toBe('UPSTREAM_ERROR');
    const msg = capturedErr instanceof Error ? capturedErr.message : '';
    expect(msg).toContain('4031');
    expect(msg).toContain('版本过低');
    expect(msg).not.toContain(SECRET_SESSION_ID);
    expect(msg).not.toContain('sessionid=');
  });
});

describe('QishuiSourceAdapter', () => {
  const validCreds = serializeQishuiCredentials({
    sessionId: SECRET_SESSION_ID,
    cookie: SECRET_COOKIE,
    platformUserId: '888000111',
    nickname: '测试汽水号',
    device: generateDeviceIdentity((len) => '9876543210123456789'.slice(0, len)),
    expiresAt: null
  });

  it('首次无游标执行 baseline-only，不涌入历史歌曲；后续仅增量拉取新增点赞', async () => {
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/luna/pc/user/collection/mixed') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status_code: 0,
              has_more: true,
              next_cursor: 'srv-page-2',
              total_num: 2,
              mixed_collections: [
                {
                  playable: {
                    id: 't-102',
                    name: '新歌 B',
                    artists: [{ name: '歌手乙' }],
                    album: { name: '专辑二' },
                    duration: 215,
                    isrc: 'CNB012400002'
                  }
                },
                {
                  playable: {
                    id: 't-101',
                    name: '老歌 A',
                    artists: [{ name: '歌手甲' }],
                    album: { name: '专辑一' },
                    duration: 198,
                    isrc: 'CNA012400001'
                  }
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected path: ${url.pathname}`));
    });

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const account = makeAccount(validCreds, null);

    // 首次仅建基线
    const baseline = await adapter.fetchLikesSince(account, null);
    expect(baseline.items).toEqual([]);
    expect(baseline.hasMore).toBe(false);
    expect(baseline.nextCursor).toBeTruthy();

    // 基线后无新增：仅 1 次请求，返回空列表
    fetchMock.mockClear();
    const noNew = await adapter.fetchLikesSince(account, baseline.nextCursor);
    expect(noNew.items).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 新增 t-103：仅拉取 t-103
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status_code: 0,
          has_more: false,
          mixed_collections: [
            {
              playable: {
                id: 't-103',
                name: '刚喜欢的新歌',
                artists: [{ name: '歌手丙' }],
                album: { name: '专辑三' },
                duration: 240
              }
            },
            {
              playable: {
                id: 't-102',
                name: '新歌 B',
                artists: [{ name: '歌手乙' }],
                album: { name: '专辑二' },
                duration: 215
              }
            }
          ]
        }),
        { status: 200 }
      )
    );

    const delta = await adapter.fetchLikesSince(account, baseline.nextCursor);
    expect(delta.items).toHaveLength(1);
    expect(delta.items[0]?.platformTrackId).toBe('t-103');
    expect(delta.items[0]?.durationMs).toBe(240_000);
  });

  it('HTTP 429 抛出结构化 RateLimitedError，凭据失效抛出脱敏 AuthExpiredError', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('too many requests', {
          status: 429,
          headers: { 'retry-after': '12' }
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status_code: 1001, msg: `bad ${SECRET_SESSION_ID}` }), {
          status: 200
        })
      );

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const account = makeAccount(validCreds, serializeBaselineCursor('t-1'));

    await expect(adapter.fetchLikesSince(account, account.cursor)).rejects.toMatchObject({
      name: RateLimitedError.name,
      retryAfterMs: 12_000
    });

    let capturedError: unknown = null;
    try {
      await adapter.fetchLikesSince(account, account.cursor);
    } catch (err) {
      capturedError = err;
    }
    expect(capturedError).toBeInstanceOf(AuthExpiredError);
    const message = capturedError instanceof Error ? capturedError.message : '';
    expect(message).not.toContain(SECRET_SESSION_ID);
    expect(message).not.toContain('sessionid=');
  });

  it('checkAuth 过期时返回 valid=false 而不崩溃', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.checkAuth(makeAccount(validCreds));
    expect(result.valid).toBe(false);
    expect(result.reason).toBeDefined();
    expect(result.reason).not.toContain(SECRET_SESSION_ID);
  });

  it('fetchAllLikesPaged 支持历史分页拉取', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: 0,
            has_more: true,
            next_cursor: 'cursor-p2',
            total_num: 2,
            mixed_collections: [
              {
                playable: { id: 'h-1', name: '历史1', artists: [{ name: 'A' }], duration: 180 }
              }
            ]
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: 0,
            has_more: false,
            total_num: 2,
            mixed_collections: [
              {
                playable: { id: 'h-2', name: '历史2', artists: [{ name: 'B' }], duration: 200 }
              }
            ]
          }),
          { status: 200 }
        )
      );

    const adapter = new QishuiSourceAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      pageSize: 1
    });
    const page2 = await adapter.fetchAllLikesPaged(makeAccount(validCreds), 2);
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.platformTrackId).toBe('h-2');
    expect(page2.hasMore).toBe(false);
  });

  function likes(ids: string[], next?: string) {
    return Response.json({
      status_code: 0, has_more: next !== undefined, next_cursor: next,
      mixed_collections: ids.map(id => ({ playable: { id, name: id, artists: [{ name: '歌手' }] } }))
    });
  }

  it.each(['', '2', '1'])('空页继续翻页，坏游标 %s 不越过尾页', async (bad) => {
    let broken = true;
    const adapter = new QishuiSourceAdapter({
      fetchImpl: input => {
        const key = new URL(input instanceof Request ? input.url : input).searchParams.get('cursor');
        if (!key) return Promise.resolve(likes(['Z', 'Y'], '1'));
        if (key === '1') return Promise.resolve(likes([], '2'));
        return Promise.resolve(broken ? likes(['W'], bad) : likes(['X', 'A']));
      }
    });
    const account = makeAccount(validCreds, 'A');
    await expect(adapter.fetchLikesSince(account, 'A')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    broken = false;
    const result = await adapter.fetchLikesSince(account, 'A');
    expect(result.items.map(item => item.platformTrackId)).toEqual(['Z', 'Y', 'X']);
    expect(parseBaselineCursor(result.nextCursor)?.anchorTrackId).toBe('Z');
  });

  it('跨批空页游标成环时保留断点，恢复后继续到旧锚点', async () => {
    let broken = true;
    const adapter = new QishuiSourceAdapter({
      maxDeltaPages: 1,
      fetchImpl: input => {
        const key = new URL(input instanceof Request ? input.url : input).searchParams.get('cursor');
        if (!key) return Promise.resolve(likes(['Z'], 'p1'));
        if (key === 'p1') return Promise.resolve(likes([], 'p2'));
        return Promise.resolve(broken ? likes([], 'p1') : likes(['X', 'A']));
      }
    });
    const account = makeAccount(validCreds);
    const first = await adapter.fetchLikesSince(account, 'A');
    const empty = await adapter.fetchLikesSince(account, first.nextCursor);
    expect(empty.hasMore).toBe(true);
    await expect(adapter.fetchLikesSince(account, empty.nextCursor)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR'
    });
    broken = false;
    const tail = await adapter.fetchLikesSince(account, empty.nextCursor);
    expect(tail.items.map(item => item.platformTrackId)).toEqual(['X']);
    expect(parseBaselineCursor(tail.nextCursor)?.anchorTrackId).toBe('Z');
  });

  it.each([1, 10])('每批最多 %i 页，跨重启、失败与首页插入仍可到达尾页', async limit => {
    const ids = [...Array.from({ length: 13 }, (_, i) => String(i)), 'A'];
    const calls: number[] = [];
    let fail = false;
    const fetchImpl: typeof fetch = input => {
      const offset = Number(new URL(input instanceof Request ? input.url : input).searchParams.get('cursor'));
      calls.push(offset);
      if (fail) return Promise.resolve(new Response('', { status: 503 }));
      return Promise.resolve(likes(ids.slice(offset, offset + 1),
        offset + 1 < ids.length ? String(offset + 1) : undefined));
    };
    const read = (cursor: string | null) => new QishuiSourceAdapter({
      fetchImpl, pageSize: 1, ...(limit === 1 ? { maxDeltaPages: 1 } : {})
    }).fetchLikesSince(makeAccount(validCreds, cursor), cursor);
    let result = await read('A');
    const received = result.items.map(item => item.platformTrackId);
    expect(result.hasMore).toBe(true);
    expect(calls).toHaveLength(limit);
    expect(parseBaselineCursor(result.nextCursor)?.anchorTrackId).toBe('A');
    ids.unshift('later');
    fail = true;
    await expect(read(result.nextCursor)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    fail = false;
    for (let batch = 0; batch < 16 && result.hasMore; batch++) {
      result = await read(result.nextCursor);
      received.push(...result.items.map(item => item.platformTrackId));
    }
    expect(calls.slice(limit, limit + 2)).toEqual([limit, limit]);
    expect(result.hasMore).toBe(false);
    expect(received).toEqual(ids.slice(1, -1));
    expect(parseBaselineCursor(result.nextCursor)?.anchorTrackId).toBe('0');
    expect((await read(result.nextCursor)).items.map(item => item.platformTrackId)).toEqual(['later']);
  });

  it('回归 #2：跨页新增 51 首不漏歌；触发 maxDeltaPages 上限时返回 hasMore=true 且保留原锚点', async () => {
    const allTracks = Array.from({ length: 55 }, (_, i) => ({
      id: `new-${String(55 - i)}`,
      name: `Track ${String(55 - i)}`,
      artists: [{ name: 'A' }],
      duration: 180
    }));
    // 第 52..55 为既有锚点
    const baselineCursor = serializeBaselineCursor('new-4', null, 1_000, ['new-4', 'new-3', 'new-2', 'new-1']);

    const makePagedFetch = () =>
      vi.fn((input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const start = Number(url.searchParams.get('cursor') ?? '0') || 0;
        const count = Number(url.searchParams.get('count') ?? '50');
        const slice = allTracks.slice(start, start + count);
        const nextIdx = start + slice.length;
        const hasMore = nextIdx < allTracks.length;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status_code: 0,
              has_more: hasMore,
              next_cursor: hasMore ? String(nextIdx) : null,
              mixed_collections: slice.map((playable) => ({ playable }))
            }),
            { status: 200 }
          )
        );
      }) as unknown as typeof fetch;

    const fullAdapter = new QishuiSourceAdapter({ fetchImpl: makePagedFetch(), pageSize: 50, maxDeltaPages: 5 });
    const delta = await fullAdapter.fetchLikesSince(makeAccount(validCreds, baselineCursor), baselineCursor);
    expect(delta.items).toHaveLength(51);
    expect(delta.hasMore).toBe(false);
    expect(delta.nextCursor).not.toBe(baselineCursor);

    // 限制 maxDeltaPages=1：尚未触及锚点，应准确返回 hasMore=true 并保留原锚点
    const cappedAdapter = new QishuiSourceAdapter({ fetchImpl: makePagedFetch(), pageSize: 50, maxDeltaPages: 1 });
    const partial = await cappedAdapter.fetchLikesSince(makeAccount(validCreds, baselineCursor), baselineCursor);
    expect(partial.items).toHaveLength(50);
    expect(partial.hasMore).toBe(true);
    expect(parseBaselineCursor(partial.nextCursor)?.anchorTrackId).toBe('new-4');
    const tail = await cappedAdapter.fetchLikesSince(makeAccount(validCreds), partial.nextCursor);
    expect(tail.items.map(item => item.platformTrackId)).toEqual(['new-5']);
    expect(tail.hasMore).toBe(false);
  });

  it('回归 #3：取消最新第 1 首点赞后，滚动锚点窗口命中第 2..20 首，返回 0 首新增不误导历史', async () => {
    const originalList = Array.from({ length: 30 }, (_, i) => ({
      id: `track-${String(30 - i)}`,
      name: `歌 ${String(30 - i)}`,
      artists: [{ name: 'Artist' }],
      duration: 200
    }));
    // 用户取消点赞了最新第 1 首 track-30
    const afterUnlike = originalList.slice(1);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: 0,
            has_more: false,
            mixed_collections: originalList.map((playable) => ({ playable }))
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: 0,
            has_more: false,
            mixed_collections: afterUnlike.map((playable) => ({ playable }))
          }),
          { status: 200 }
        )
      ) as unknown as typeof fetch;

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock });
    const baseline = await adapter.fetchLikesSince(makeAccount(validCreds, null), null);
    expect(baseline.items).toEqual([]);

    const delta = await adapter.fetchLikesSince(makeAccount(validCreds, baseline.nextCursor), baseline.nextCursor);
    expect(delta.items).toHaveLength(0);
    expect(delta.hasMore).toBe(false);
  });

  it('回归 #4 & #8：畸形响应（200 {} / 空体 / 敏感 status_code）抛脱敏 UPSTREAM_ERROR 且不建空基线', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response('not-json-body-secret-token', { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status_code: `ERR_${SECRET_SESSION_ID}`, mixed_collections: [] }),
          { status: 200 }
        )
      ) as unknown as typeof fetch;

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock });

    for (let i = 0; i < 3; i += 1) {
      let err: unknown = null;
      try {
        await adapter.fetchLikesSince(makeAccount(validCreds, null), null);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      const msg = err instanceof Error ? err.message : '';
      expect((err as { code?: string }).code).toBe('UPSTREAM_ERROR');
      expect(msg).not.toContain(SECRET_SESSION_ID);
      expect(msg).not.toContain('not-json-body-secret-token');
    }
  });

  it('回归 #10：扫码识别 cancelled / canceled / rejected 为 cancelled 终态', async () => {
    for (const status of ['cancelled', 'canceled', 'rejected']) {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ message: 'success', data: { error_code: 0, token: `tok-${status}` } }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ message: 'success', data: { error_code: 0, status } }),
            { status: 200 }
          )
        ) as unknown as typeof fetch;

      const client = new QishuiQrLoginClient({ fetchImpl, minPollIntervalMs: 0 });
      const session = await client.startQrLogin();
      const poll = await client.pollQrLogin(session);
      expect(poll.status).toBe('cancelled');
    }
  });

  it('回归 #11：历史分页空列表且游标未前进时直接终止分页', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status_code: 0,
          has_more: true,
          next_cursor: 'stuck-cursor',
          mixed_collections: []
        }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock });
    const batch = await adapter.fetchHistoryBatch(makeAccount(validCreds), 1, 50, 'stuck-cursor');
    expect(batch.items).toEqual([]);
    expect(batch.hasMore).toBe(false);
    expect(batch.nextCursor).toBeNull();
  });

  it('回归 #12：纯数字文本旧锚点 "12" 正确兼容识别为单 ID 锚点', () => {
    const parsed = parseBaselineCursor('12');
    expect(parsed).not.toBeNull();
    expect(parsed?.mode).toBe('baseline');
    expect(parsed?.anchorTrackId).toBe('12');
    expect(parsed?.anchorTrackIds).toEqual(['12']);
  });

  it('回归 #13：冷却窗口返回「等待扫码中」，且 QishuiSourceAdapter 携带 PC 客户端请求头与参数', async () => {
    let nowMs = 1_700_000_000_000;
    const qrFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ message: 'success', data: { error_code: 0, token: 'tok-cool-msg' } }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ message: 'success', data: { error_code: 0, status: 'new' } }),
          { status: 200 }
        )
      ) as unknown as typeof fetch;

    const qrClient = new QishuiQrLoginClient({
      fetchImpl: qrFetch,
      now: () => nowMs
    });
    const session = await qrClient.startQrLogin();
    await qrClient.pollQrLogin(session);
    nowMs += 2_000;
    const cooling = await qrClient.pollQrLogin(session);
    expect(cooling.status).toBe('waiting');
    expect(cooling.message).toBe('等待扫码中');
    expect(cooling.message).not.toContain('间隔不足');

    const capturedHeaders: Headers[] = [];
    const capturedUrls: URL[] = [];
    const adapterFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      capturedUrls.push(
        new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      );
      capturedHeaders.push(new Headers(init?.headers));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            status_code: 0,
            my_info: { id: '888000111', nickname: '汽水测试号' }
          }),
          { status: 200 }
        )
      );
    }) as unknown as typeof fetch;

    const adapter = new QishuiSourceAdapter({ fetchImpl: adapterFetch });
    const check = await adapter.checkAuth(makeAccount(validCreds));
    expect(check.valid).toBe(true);
    expect(capturedHeaders[0]?.get('user-agent')).toContain('LunaPC/');
    expect(capturedHeaders[0]?.get('x-luna-background-type')).toBe('foreground');
    expect(capturedHeaders[0]?.get('x-luna-is-background-req')).toBe('0');
    expect(capturedHeaders[0]?.get('x-luna-is-local-user')).toBe('1');
    expect(capturedUrls[0]?.searchParams.get('app_name')).toBe('luna_pc');
    expect(capturedUrls[0]?.searchParams.get('version_name')).toBe('3.3.0');
  });

  it('回归 #14：collection/mixed 返回仅含 status_info 空信封时回退 me/playlist 与 playlist/detail', async () => {
    const requestedPaths: string[] = [];
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      requestedPaths.push(url.pathname);
      if (url.pathname === '/luna/pc/user/collection/mixed') {
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake-log-id', now: 1_700_000_000, now_ts_ms: 1_700_000_000_000 }
          })
        );
      }
      if (url.pathname === '/luna/pc/me/playlist') {
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake-log-id-2', now: 1_700_000_000, now_ts_ms: 1_700_000_000_000 },
            playlists: [
              { id: 'pl-douyin', title: '抖音收藏的音乐', type: 4 },
              { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 3 }
            ],
            total_num: 2
          })
        );
      }
      if (url.pathname === '/luna/pc/playlist/detail') {
        const cursor = url.searchParams.get('cursor');
        expect(url.searchParams.get('playlist_id')).toBe('pl-liked');
        if (!cursor) {
          return Promise.resolve(
            Response.json({
              status_info: { log_id: 'fake-log-id-3', now: 1_700_000_000, now_ts_ms: 1_700_000_000_000 },
              has_more: true,
              next_cursor: 'p2',
              playlist: { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 3 },
              media_resources: [
                {
                  id: 'mr-1',
                  type: 'track',
                  entity: {
                    track_wrapper: {
                      track: {
                        id: 'trk-new',
                        name: '示例新歌',
                        artists: [{ name: '示例歌手' }],
                        album: { name: '示例专辑' },
                        duration: 249429
                      }
                    }
                  }
                },
                {
                  id: 'mr-video',
                  type: 'video',
                  entity: {
                    track_wrapper: {
                      track: { id: 'vid-1', name: '应被跳过的视频', artists: [{ name: 'X' }] }
                    }
                  }
                }
              ]
            })
          );
        }
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake-log-id-4', now: 1_700_000_000, now_ts_ms: 1_700_000_000_000 },
            has_more: false,
            next_cursor: '',
            playlist: { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 3 },
            media_resources: [
              {
                id: 'mr-2',
                type: 'track',
                entity: {
                  track_wrapper: {
                    track: {
                      id: 'trk-anchor',
                      name: '既有锚点曲目',
                      artists: [{ name: '旧歌手' }],
                      duration: 180000
                    }
                  }
                }
              }
            ]
          })
        );
      }
      return Promise.reject(new Error(`Unexpected path: ${url.pathname}`));
    }) as unknown as typeof fetch;

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock, pageSize: 2 });
    const delta = await adapter.fetchLikesSince(makeAccount(validCreds, 'trk-anchor'), 'trk-anchor');
    expect(delta.items).toHaveLength(1);
    expect(delta.items[0]?.platformTrackId).toBe('trk-new');
    expect(delta.items[0]?.title).toBe('示例新歌');
    expect(delta.items[0]?.durationMs).toBe(249429);
    expect(delta.hasMore).toBe(false);
    expect(parseBaselineCursor(delta.nextCursor)?.anchorTrackId).toBe('trk-new');
    // 同一轮翻页只查一次 me/playlist
    expect(requestedPaths).toEqual([
      '/luna/pc/user/collection/mixed',
      '/luna/pc/me/playlist',
      '/luna/pc/playlist/detail',
      '/luna/pc/playlist/detail'
    ]);

    const batch = await adapter.fetchHistoryBatch(makeAccount(validCreds), 1, 2);
    expect(batch.total).toBe(3);
    expect(batch.items.map((item) => item.platformTrackId)).toEqual(['trk-new']);
    expect(batch.hasMore).toBe(true);
    expect(batch.nextCursor).toBe('p2');
  });

  it('回归 #15：显式非法 mixed_collections 或回退歌单/详情缺少有效列表时仍抛 UPSTREAM_ERROR', async () => {
    const adapter1 = new QishuiSourceAdapter({
      fetchImpl: vi.fn().mockResolvedValueOnce(
        Response.json({
          status_info: { log_id: 'fake' },
          mixed_collections: 'not-an-array'
        })
      ) as unknown as typeof fetch
    });
    await expect(adapter1.fetchLikesSince(makeAccount(validCreds, null), null)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: '汽水喜爱列表响应缺少有效条目列表'
    });

    const adapter2 = new QishuiSourceAdapter({
      fetchImpl: vi
        .fn()
        .mockResolvedValueOnce(Response.json({ status_info: { log_id: 'fake' } }))
        .mockResolvedValueOnce(Response.json({ status_info: { log_id: 'fake' }, playlists: [] })) as unknown as typeof fetch
    });
    await expect(adapter2.fetchLikesSince(makeAccount(validCreds, null), null)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: '汽水喜爱列表响应缺少有效条目列表'
    });

    const adapter3 = new QishuiSourceAdapter({
      fetchImpl: vi
        .fn()
        .mockResolvedValueOnce(Response.json({ status_info: { log_id: 'fake' } }))
        .mockResolvedValueOnce(
          Response.json({
            status_info: { log_id: 'fake' },
            playlists: [{ id: 'pl-liked', title: '我喜欢的音乐', type: 1 }]
          })
        )
        .mockResolvedValueOnce(Response.json({ status_info: { log_id: 'fake' } })) as unknown as typeof fetch
    });
    await expect(adapter3.fetchLikesSince(makeAccount(validCreds, null), null)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: '汽水喜爱列表响应缺少有效条目列表'
    });
  });

  it('回归 #16：纯视频首页 + p2 歌曲 old 在页码与显式游标两种历史导入模式下均能取回 old', async () => {
    const makeVideoFirstFetch = () =>
      vi.fn((input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/luna/pc/user/collection/mixed') {
          return Promise.resolve(Response.json({ status_info: { log_id: 'fake' } }));
        }
        if (url.pathname === '/luna/pc/me/playlist') {
          return Promise.resolve(
            Response.json({
              status_info: { log_id: 'fake' },
              playlists: [{ id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 1 }]
            })
          );
        }
        if (url.pathname === '/luna/pc/playlist/detail') {
          const cursor = url.searchParams.get('cursor');
          if (!cursor) {
            return Promise.resolve(
              Response.json({
                status_info: { log_id: 'fake' },
                has_more: true,
                next_cursor: 'p2',
                playlist: { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 1 },
                media_resources: [
                  {
                    id: 'vid-only',
                    type: 'video',
                    entity: { track_wrapper: { track: { id: 'vid-1', name: '视频条目' } } }
                  }
                ]
              })
            );
          }
          if (cursor === 'p2') {
            return Promise.resolve(
              Response.json({
                status_info: { log_id: 'fake' },
                has_more: false,
                next_cursor: '',
                playlist: { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 1 },
                media_resources: [
                  {
                    id: 'mr-old',
                    type: 'track',
                    entity: {
                      track_wrapper: {
                        track: { id: 'old', name: '老歌', artists: [{ name: '歌手' }], duration: 180000 }
                      }
                    }
                  }
                ]
              })
            );
          }
        }
        return Promise.reject(new Error(`Unexpected URL: ${url.toString()}`));
      }) as unknown as typeof fetch;

    const pageModeAdapter = new QishuiSourceAdapter({ fetchImpl: makeVideoFirstFetch() });
    const pageBatch = await pageModeAdapter.fetchHistoryBatch(makeAccount(validCreds), 1, 50);
    expect(pageBatch.items.map((item) => item.platformTrackId)).toEqual(['old']);
    expect(pageBatch.hasMore).toBe(false);

    const cursorModeAdapter = new QishuiSourceAdapter({ fetchImpl: makeVideoFirstFetch() });
    const cursorBatch = await cursorModeAdapter.fetchHistoryBatch(makeAccount(validCreds), 1, 50, '');
    expect(cursorBatch.items.map((item) => item.platformTrackId)).toEqual(['old']);
    expect(cursorBatch.hasMore).toBe(false);

    // 游标成环时必须抛脱敏 UPSTREAM_ERROR
    const loopAdapter = new QishuiSourceAdapter({
      fetchImpl: vi.fn((input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/luna/pc/user/collection/mixed') {
          return Promise.resolve(Response.json({ status_info: { log_id: 'fake' } }));
        }
        if (url.pathname === '/luna/pc/me/playlist') {
          return Promise.resolve(
            Response.json({
              status_info: { log_id: 'fake' },
              playlists: [{ id: 'pl-liked', title: '我喜欢的音乐', type: 1 }]
            })
          );
        }
        const cursor = url.searchParams.get('cursor');
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake' },
            has_more: true,
            next_cursor: cursor === 'p2' ? 'p3' : 'p2',
            media_resources: [{ id: 'v', type: 'video' }]
          })
        );
      }) as unknown as typeof fetch
    });
    await expect(loopAdapter.fetchHistoryBatch(makeAccount(validCreds), 1, 50, '')).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR'
    });

    // 回归 #19：显式传入游标 p2 时，若该页纯视频且 has_more=true 且 next_cursor 仍为 p2，必须抛 UPSTREAM_ERROR
    const stalledVideoAdapter = new QishuiSourceAdapter({
      fetchImpl: vi.fn((input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/luna/pc/user/collection/mixed') {
          return Promise.resolve(Response.json({ status_info: { log_id: 'fake' } }));
        }
        if (url.pathname === '/luna/pc/me/playlist') {
          return Promise.resolve(
            Response.json({
              status_info: { log_id: 'fake' },
              playlists: [{ id: 'pl-liked', title: '我喜欢的音乐', type: 1 }]
            })
          );
        }
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake' },
            has_more: true,
            next_cursor: 'p2',
            media_resources: [{ id: 'vid-stuck', type: 'video' }]
          })
        );
      }) as unknown as typeof fetch
    });
    await expect(
      stalledVideoAdapter.fetchHistoryBatch(makeAccount(validCreds), 1, 50, 'p2')
    ).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: '汽水历史分页游标无效或循环，请稍后重试'
    });
  });

  it('回归 #17：纯视频首页建基线续翻锚定首曲，列表未变再次同步零投递', async () => {
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/luna/pc/user/collection/mixed') {
        return Promise.resolve(Response.json({ status_info: { log_id: 'fake' } }));
      }
      if (url.pathname === '/luna/pc/me/playlist') {
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake' },
            playlists: [{ id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 1 }]
          })
        );
      }
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake' },
            has_more: true,
            next_cursor: 'p2',
            playlist: { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 1 },
            media_resources: [{ id: 'vid-1', type: 'video' }]
          })
        );
      }
      return Promise.resolve(
        Response.json({
          status_info: { log_id: 'fake' },
          has_more: false,
          next_cursor: '',
          playlist: { id: 'pl-liked', title: '我喜欢的音乐', type: 1, count_tracks: 1 },
          media_resources: [
            {
              id: 'mr-1',
              type: 'track',
              entity: {
                track_wrapper: {
                  track: { id: 'old', name: '首曲', artists: [{ name: '歌手' }], duration: 200000 }
                }
              }
            }
          ]
        })
      );
    }) as unknown as typeof fetch;

    const adapter = new QishuiSourceAdapter({ fetchImpl: fetchMock });
    const baseline = await adapter.fetchLikesSince(makeAccount(validCreds, null), null);
    expect(baseline.items).toEqual([]);
    expect(baseline.hasMore).toBe(false);
    expect(parseBaselineCursor(baseline.nextCursor)?.anchorTrackId).toBe('old');

    const nextSync = await adapter.fetchLikesSince(
      makeAccount(validCreds, baseline.nextCursor),
      baseline.nextCursor
    );
    expect(nextSync.items).toEqual([]);
    expect(nextSync.hasMore).toBe(false);
  });

  it('回归 #18：空歌单 count_tracks=0 且无后页省略 media_resources 可建基线，否则仍抛 UPSTREAM_ERROR', async () => {
    const emptyFetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/luna/pc/user/collection/mixed') {
        return Promise.resolve(Response.json({ status_info: { log_id: 'fake' } }));
      }
      if (url.pathname === '/luna/pc/me/playlist') {
        return Promise.resolve(
          Response.json({
            status_info: { log_id: 'fake' },
            playlists: [{ id: 'pl-empty', title: '我喜欢的音乐', type: 1, count_tracks: 0 }]
          })
        );
      }
      return Promise.resolve(
        Response.json({
          status_info: { log_id: 'fake' },
          has_more: false,
          playlist: { id: 'pl-empty', title: '我喜欢的音乐', type: 1, count_tracks: 0 }
        })
      );
    }) as unknown as typeof fetch;

    const emptyAdapter = new QishuiSourceAdapter({ fetchImpl: emptyFetch });
    const baseline = await emptyAdapter.fetchLikesSince(makeAccount(validCreds, null), null);
    expect(baseline.items).toEqual([]);
    expect(baseline.hasMore).toBe(false);
    expect(parseBaselineCursor(baseline.nextCursor)?.anchorTrackId).toBeNull();

    const badPayloads: Array<Record<string, unknown>> = [
      { status_info: { log_id: 'fake' }, has_more: false, playlist: { id: 'pl-1', count_tracks: 5 } },
      { status_info: { log_id: 'fake' }, has_more: false, playlist: { id: 'pl-2' } },
      { status_info: { log_id: 'fake' }, has_more: true, playlist: { id: 'pl-3', count_tracks: 0 } }
    ];

    for (const badPayload of badPayloads) {
      const badAdapter = new QishuiSourceAdapter({
        fetchImpl: vi
          .fn()
          .mockResolvedValueOnce(Response.json({ status_info: { log_id: 'fake' } }))
          .mockResolvedValueOnce(
            Response.json({
              status_info: { log_id: 'fake' },
              playlists: [{ id: 'pl-bad', title: '我喜欢的音乐', type: 1 }]
            })
          )
          .mockResolvedValueOnce(Response.json(badPayload)) as unknown as typeof fetch
      });
      await expect(badAdapter.fetchLikesSince(makeAccount(validCreds, null), null)).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        message: '汽水喜爱列表响应缺少有效条目列表'
      });
    }
  });
});
