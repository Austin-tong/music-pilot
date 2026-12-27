import { describe, expect, it, vi } from 'vitest';
import {
  AuthExpiredError,
  RateLimitedError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  DEFAULT_MIN_POLL_INTERVAL_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  QishuiQrLoginClient,
  QishuiSourceAdapter,
  generateDeviceIdentity,
  serializeBaselineCursor,
  serializeQishuiCredentials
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
    const device = generateDeviceIdentity(() => '1234567890123456789');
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

    // 6 秒最小轮询间隔内不发上游请求
    nowMs += 2_000;
    const throttled = await client.pollQrLogin(session);
    expect(throttled.status).toBe('waiting');
    if (throttled.status === 'waiting') {
      expect(throttled.cooling).toBe(true);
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
  });
});

describe('QishuiSourceAdapter', () => {
  const validCreds = serializeQishuiCredentials({
    sessionId: SECRET_SESSION_ID,
    cookie: SECRET_COOKIE,
    platformUserId: '888000111',
    nickname: '测试汽水号',
    device: generateDeviceIdentity(() => '9876543210123456789'),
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
});
