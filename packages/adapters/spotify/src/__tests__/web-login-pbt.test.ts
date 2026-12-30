import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  clampRetryAfterMs
} from '../../../../core/src/index.js';
import {
  createSpotifyWebSessionRefresher,
  type CdpWebSocketLike,
  type SpawnedBrowserHandle
} from '../web-login.js';

class FakeCdpSocket implements CdpWebSocketLike {
  readyState = 1;
  closed = false;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (event: unknown) => void);
    this.listeners.set(type, list);
  }

  send(): void {}

  close(): void {
    this.closed = true;
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  emitCdp(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBrowserHandle() {
  const closeSpy = vi.fn(() => Promise.resolve());
  const handle: SpawnedBrowserHandle = {
    pid: 42424,
    wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/pbt',
    isAlive: () => closeSpy.mock.calls.length === 0,
    close: closeSpy
  };
  return { handle, closeSpy };
}

type RefreshEvent =
  | { type: 'stale_prev_token' }
  | { type: 'half_baked_no_client_token' }
  | { type: 'valid_complete_token'; idx: number }
  | { type: 'http_429'; retryAfterSec: number }
  | { type: 'http_503' }
  | { type: 'invalid_check' }
  | { type: 'valid_check' };

const refreshEventArb: fc.Arbitrary<RefreshEvent> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ type: 'stale_prev_token' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'half_baked_no_client_token' as const }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('valid_complete_token' as const), idx: fc.integer({ min: 1, max: 5 }) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('http_429' as const), retryAfterSec: fc.integer({ min: 1, max: 600 }) }) },
  { weight: 1, arbitrary: fc.constant({ type: 'http_503' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'invalid_check' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'valid_check' as const }) }
);

describe('Spotify 无头续期状态机属性测试（fast-check）', () => {
  it('不变量 1/2/4：半成品与旧令牌不触发 /v1/me，429 立即中止且冷却 >= clampRetryAfterMs，句柄零泄漏', async () => {
    const seed = 20261241;
    let rateLimitHits = 0;
    let cooldownReThrowHits = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(refreshEventArb, { minLength: 1, maxLength: 6 }),
        async (events) => {
          const dir = makeTempDir('sp-pbt-1-');
          let nowMs = 1_000_000;
          const { handle, closeSpy } = makeBrowserHandle();
          const launchBrowser = vi.fn(() => Promise.resolve(handle));
          const sockets: FakeCdpSocket[] = [];
          const socket = new FakeCdpSocket();
          let createWsCall = 0;
          const createWebSocket = vi.fn(() => {
            createWsCall += 1;
            if (createWsCall === 1) {
              return socket;
            }
            const next = new FakeCdpSocket();
            sockets.push(next);
            return next;
          });

          let verifyEndpointCalls = 0;
          let expected429Ms: number | null = null;
          let sent429Ms: number | null = null;
          let nextFetchMode: 'ok' | '429' | '503' | '401' = 'ok';

          const fetchImpl: typeof globalThis.fetch = vi.fn(
            (input: string | URL | Request, init?: RequestInit) => {
              const url =
                typeof input === 'string'
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              const isV1Me = url.includes('/v1/me');
              const isPathfinder = url.includes('/pathfinder/v2/query');
              if (isV1Me || isPathfinder) {
                verifyEndpointCalls += 1;
                const headers = new Headers(init?.headers);
                const auth = headers.get('Authorization') ?? '';
                // 不变量 1：旧令牌绝不能打到 /v1/me 或 Pathfinder 校验端点
                expect(auth).not.toBe('Bearer stale-prev-token');
                // 不变量 1：无 client-token 的半成品候选绝不能打到 /v1/me 或 Pathfinder 校验端点
                expect(headers.get('client-token')).toBeTruthy();

                if (nextFetchMode === '429') {
                  const retrySec =
                    expected429Ms !== null ? Math.max(1, Math.round(expected429Ms / 1000)) : 60;
                  sent429Ms = retrySec * 1000;
                  return Promise.resolve(
                    new Response('rate limited', {
                      status: 429,
                      headers: { 'retry-after': String(retrySec) }
                    })
                  );
                }
                if (nextFetchMode === '503') {
                  return Promise.resolve(new Response('unavailable', { status: 503 }));
                }
                if (nextFetchMode === '401') {
                  return Promise.resolve(new Response('unauthorized', { status: 401 }));
                }
                if (isPathfinder) {
                  return Promise.resolve(
                    new Response(
                      JSON.stringify({
                        data: {
                          me: {
                            profile: {
                              accountId: 'real-user-1',
                              name: 'Real',
                              uri: 'spotify:user:real-user-1'
                            }
                          }
                        }
                      }),
                      {
                        status: 200,
                        headers: { 'content-type': 'application/json' }
                      }
                    )
                  );
                }
                return Promise.resolve(
                  new Response(
                    JSON.stringify({ id: 'real-user-1', display_name: 'Real', country: 'US' }),
                    {
                      status: 200,
                      headers: { 'content-type': 'application/json' }
                    }
                  )
                );
              }
              return Promise.resolve(new Response('{}', { status: 200 }));
            }
          );

          const refresher = createSpotifyWebSessionRefresher({
            dataDir: dir,
            detectBrowser: () => '/usr/bin/fake-chrome',
            launchBrowser,
            createWebSocket,
            fetchImpl,
            now: () => nowMs,
            timeoutMs: 80,
            cooldownMs: 30_000,
            nudgeDelayMs: 0
          });

          const runPromise = refresher({
            userId: 'u-pbt',
            spDc: 'sp-dc-pbt',
            previousAccessToken: 'stale-prev-token'
          });

          // 等待浏览器启动与 WS 注册监听
          await Promise.resolve();
          await Promise.resolve();
          socket.emit('open');

          let reqSeq = 0;
          for (const event of events) {
            reqSeq += 1;
            switch (event.type) {
              case 'stale_prev_token':
                socket.emitCdp({
                  method: 'Network.requestWillBeSent',
                  params: {
                    requestId: `req-stale-${reqSeq}`,
                    request: {
                      url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                      headers: {
                        Authorization: 'Bearer stale-prev-token',
                        'client-token': 'ct-valid',
                        Cookie: 'sp_dc=sp-dc-pbt'
                      }
                    }
                  }
                });
                break;
              case 'half_baked_no_client_token':
                socket.emitCdp({
                  method: 'Network.requestWillBeSent',
                  params: {
                    requestId: `req-half-${reqSeq}`,
                    request: {
                      url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                      headers: {
                        Authorization: `Bearer half-tok-${reqSeq}`,
                        Cookie: 'sp_dc=sp-dc-pbt'
                      }
                    }
                  }
                });
                break;
              case 'http_429':
                nextFetchMode = '429';
                expected429Ms = event.retryAfterSec * 1000;
                break;
              case 'http_503':
                nextFetchMode = '503';
                break;
              case 'invalid_check':
                nextFetchMode = '401';
                break;
              case 'valid_check':
                nextFetchMode = 'ok';
                break;
              case 'valid_complete_token':
                socket.emitCdp({
                  method: 'Network.requestWillBeSent',
                  params: {
                    requestId: `req-ok-${reqSeq}`,
                    request: {
                      url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                      headers: {
                        Authorization: `Bearer fresh-tok-${event.idx}`,
                        'client-token': 'ct-valid',
                        Cookie: 'sp_dc=sp-dc-pbt'
                      }
                    }
                  }
                });
                break;
            }
          }

          let caught: unknown = null;
          try {
            await runPromise;
          } catch (error) {
            caught = error;
          }

          // 不变量 4：每次运行结束后必清理浏览器句柄（close 精确调用 1 次）与关闭 WS
          expect(closeSpy).toHaveBeenCalledTimes(1);
          expect(socket.closed).toBe(true);

          // 若本次仅注入了旧令牌，或未曾出现过任何 client-token 时的半成品候选，
          // 绝不能触发任何 /v1/me 或 Pathfinder 校验调用（若先前的旧请求已携带 session 级 client-token，
          // CDP 采集器会合法合并该 client-token 到后续新 token 候选上）
          let sessionHasClientToken = false;
          let hasCheckableCandidate = false;
          for (const event of events) {
            if (event.type === 'stale_prev_token') {
              sessionHasClientToken = true;
            } else if (event.type === 'valid_complete_token') {
              sessionHasClientToken = true;
              hasCheckableCandidate = true;
            } else if (event.type === 'half_baked_no_client_token' && sessionHasClientToken) {
              hasCheckableCandidate = true;
            }
          }
          if (!hasCheckableCandidate) {
            expect(verifyEndpointCalls).toBe(0);
          }

          // 不变量 2：收到 429 立即中止且冷却期严格 >= clampRetryAfterMs，完整周期验证（期限前拒绝 -> 他用户隔离 -> 恰好到期出窗恢复）
          if (caught instanceof RateLimitedError) {
            expect(sent429Ms).not.toBeNull();
            const requiredCooldown = clampRetryAfterMs(sent429Ms!);
            const effectiveCooldown = Math.max(30_000, requiredCooldown);
            expect(caught.retryAfterMs).toBeGreaterThanOrEqual(requiredCooldown);
            rateLimitHits += 1;

            // 1) 期限前 1ms 仍必须拒绝，且不重新拉起浏览器
            nowMs += Math.max(0, effectiveCooldown - 1);
            await expect(
              refresher({ userId: 'u-pbt', spDc: 'sp-dc-pbt' })
            ).rejects.toBeInstanceOf(RateLimitedError);
            expect(launchBrowser).toHaveBeenCalledTimes(1);
            cooldownReThrowHits += 1;

            // 2) 同一 refresher 实例下，第二用户不受 u-pbt 冷却影响，必须能独立拉起浏览器并成功出窗
            const otherHandle = makeBrowserHandle();
            launchBrowser.mockImplementationOnce(() => Promise.resolve(otherHandle.handle));
            nextFetchMode = 'ok';
            const otherPromise = refresher({ userId: 'u-other', spDc: 'sp-dc-other' });
            await Promise.resolve();
            await Promise.resolve();
            const otherSocket = sockets[sockets.length - 1]!;
            otherSocket.emit('open');
            otherSocket.emitCdp({
              method: 'Network.requestWillBeSent',
              params: {
                requestId: 'req-other-ok',
                request: {
                  url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                  headers: {
                    Authorization: 'Bearer other-fresh-tok',
                    'client-token': 'ct-other',
                    Cookie: 'sp_dc=sp-dc-other'
                  }
                }
              }
            });
            const otherResult = await otherPromise;
            expect(otherResult.accessToken).toBe('other-fresh-tok');
            expect(otherHandle.closeSpy).toHaveBeenCalledTimes(1);
            expect(launchBrowser).toHaveBeenCalledTimes(2);

            // 3) 恰好到达冷却截止时间（nowMs === retryUntilMs）：同一 refresher 实例下原用户 u-pbt 必须重新拉起浏览器、成功出窗恢复并清理冷却
            nowMs += 1;
            const recoveryHandle = makeBrowserHandle();
            launchBrowser.mockImplementationOnce(() => Promise.resolve(recoveryHandle.handle));
            const recoveryPromise = refresher({ userId: 'u-pbt', spDc: 'sp-dc-pbt' });
            await Promise.resolve();
            await Promise.resolve();
            const recoverySocket = sockets[sockets.length - 1]!;
            recoverySocket.emit('open');
            recoverySocket.emitCdp({
              method: 'Network.requestWillBeSent',
              params: {
                requestId: 'req-recovery-ok',
                request: {
                  url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                  headers: {
                    Authorization: 'Bearer recovery-fresh-tok',
                    'client-token': 'ct-recovery',
                    Cookie: 'sp_dc=sp-dc-pbt'
                  }
                }
              }
            });
            const recoveryRes = await recoveryPromise;
            expect(recoveryRes.accessToken).toBe('recovery-fresh-tok');
            expect(recoveryHandle.closeSpy).toHaveBeenCalledTimes(1);
            expect(launchBrowser).toHaveBeenCalledTimes(3);
          }
        }
      ),
      { seed, numRuns: 35 }
    );

    // 强制防空命中：确保 429 冷却断言在随机序列中真实执行过
    expect(rateLimitHits).toBeGreaterThan(0);
    expect(cooldownReThrowHits).toBeGreaterThan(0);
  });

  it('超 1 小时 Retry-After（7200s）被钳制在 3,600,000ms 上限，恰好到期后同一用户立即出窗恢复', async () => {
    const dir = makeTempDir('sp-pbt-clamp-');
    let nowMs = 5_000_000;
    const handles: Array<{ handle: SpawnedBrowserHandle; closeSpy: ReturnType<typeof vi.fn> }> = [];
    const launchBrowser = vi.fn(() => {
      const h = makeBrowserHandle();
      handles.push(h);
      return Promise.resolve(h.handle);
    });
    const sockets: FakeCdpSocket[] = [];
    let return429 = true;

    const fetchImpl: typeof globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/pathfinder/v2/query') || url.includes('/v1/me')) {
        if (return429) {
          return Promise.resolve(
            new Response('rate limited', {
              status: 429,
              headers: { 'retry-after': '7200' }
            })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: { me: { profile: { accountId: 'u-clamp', name: 'Clamp', uri: 'spotify:user:u-clamp' } } }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser,
      createWebSocket: () => {
        const s = new FakeCdpSocket();
        sockets.push(s);
        return s;
      },
      fetchImpl,
      now: () => nowMs,
      timeoutMs: 80,
      cooldownMs: 30_000,
      nudgeDelayMs: 0
    });

    const first = refresher({ userId: 'u-clamp', spDc: 'sp-dc-c' });
    await Promise.resolve();
    await Promise.resolve();
    sockets[0]!.emit('open');
    sockets[0]!.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-clamp-1',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: {
            Authorization: 'Bearer clamp-tok-1',
            'client-token': 'ct-1',
            Cookie: 'sp_dc=sp-dc-c'
          }
        }
      }
    });

    await expect(first).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 3_600_000
    });
    expect(handles[0]!.closeSpy).toHaveBeenCalledTimes(1);

    // 3,599,999ms 仍在冷却期内：绝不重开浏览器
    nowMs += 3_599_999;
    await expect(refresher({ userId: 'u-clamp', spDc: 'sp-dc-c' })).rejects.toBeInstanceOf(
      RateLimitedError
    );
    expect(launchBrowser).toHaveBeenCalledTimes(1);

    // 恰好 3,600,000ms 出窗：重新拉起浏览器并成功恢复
    nowMs += 1;
    return429 = false;
    const second = refresher({ userId: 'u-clamp', spDc: 'sp-dc-c' });
    await Promise.resolve();
    await Promise.resolve();
    sockets[1]!.emit('open');
    sockets[1]!.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-clamp-2',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: {
            Authorization: 'Bearer clamp-tok-2',
            'client-token': 'ct-2',
            Cookie: 'sp_dc=sp-dc-c'
          }
        }
      }
    });
    const recovered = await second;
    expect(recovered.accessToken).toBe('clamp-tok-2');
    expect(launchBrowser).toHaveBeenCalledTimes(2);
    expect(handles[1]!.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('不变量 3/4：已有有效非匿名候选（含在途校验）遇总超时必返 UPSTREAM_TIMEOUT 而非 AuthExpiredError，且零泄漏', async () => {
    const seed = 20261242;
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.integer({ min: 1, max: 3 }),
        async (rejectPriorCandidate, candidateIdx) => {
          const dir = makeTempDir('sp-pbt-3-');
          const { handle, closeSpy } = makeBrowserHandle();
          const socket = new FakeCdpSocket();
          let aborted = false;
          let callCount = 0;

          const refresher = createSpotifyWebSessionRefresher({
            dataDir: dir,
            detectBrowser: () => '/usr/bin/fake-chrome',
            launchBrowser: () => Promise.resolve(handle),
            createWebSocket: () => socket,
            checkAuth: (input) => {
              callCount += 1;
              if (rejectPriorCandidate && callCount === 1) {
                return Promise.resolve({
                  valid: false,
                  accountLabel: null,
                  platformUserId: null,
                  market: null
                });
              }
              return new Promise((_resolve, reject) => {
                input.signal?.addEventListener('abort', () => {
                  aborted = true;
                  reject(new DomainError('UPSTREAM_TIMEOUT', 'aborted'));
                });
              });
            },
            timeoutMs: 45,
            nudgeDelayMs: 0
          });

          const promise = refresher({ userId: 'u-timeout', spDc: 'sp-dc-t' });
          await Promise.resolve();
          await Promise.resolve();
          socket.emit('open');

          if (rejectPriorCandidate) {
            socket.emitCdp({
              method: 'Network.requestWillBeSent',
              params: {
                requestId: `r-bad-${candidateIdx}`,
                request: {
                  url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                  headers: {
                    Authorization: `Bearer bad-tok-${candidateIdx}`,
                    'client-token': 'ct-bad',
                    Cookie: 'sp_dc=sp-dc-t'
                  }
                }
              }
            });
            await new Promise((r) => setTimeout(r, 8));
          }

          socket.emitCdp({
            method: 'Network.requestWillBeSent',
            params: {
              requestId: `r-slow-${candidateIdx}`,
              request: {
                url: 'https://api-partner.spotify.com/pathfinder/v2/query',
                headers: {
                  Authorization: `Bearer slow-valid-${candidateIdx}`,
                  'client-token': 'ct-ok',
                  Cookie: 'sp_dc=sp-dc-t'
                }
              }
            }
          });

          let caught: unknown;
          try {
            await promise;
          } catch (error) {
            caught = error;
          }

          expect(aborted).toBe(true);
          expect(closeSpy).toHaveBeenCalledTimes(1);
          expect(socket.closed).toBe(true);
          expect(caught).toBeInstanceOf(DomainError);
          expect(caught).not.toBeInstanceOf(AuthExpiredError);
          expect((caught as DomainError).code).toBe('UPSTREAM_TIMEOUT');
        }
      ),
      { seed, numRuns: 15 }
    );
  });
});
