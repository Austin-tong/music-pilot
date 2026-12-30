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
  | { type: 'valid_check' }
  | { type: 'slow_valid_candidate_then_timeout' };

const refreshEventArb: fc.Arbitrary<RefreshEvent> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ type: 'stale_prev_token' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'half_baked_no_client_token' as const }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('valid_complete_token' as const), idx: fc.integer({ min: 1, max: 5 }) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('http_429' as const), retryAfterSec: fc.integer({ min: 1, max: 600 }) }) },
  { weight: 1, arbitrary: fc.constant({ type: 'http_503' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'invalid_check' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'valid_check' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'slow_valid_candidate_then_timeout' as const }) }
);

describe('Spotify 无头续期状态机属性测试（fast-check）', () => {
  it('不变量 1/2/4：半成品与旧令牌不触发 /v1/me，429 立即中止且冷却 >= clampRetryAfterMs，句柄零泄漏', async () => {
    const seed = 20261241;
    await fc.assert(
      fc.asyncProperty(
        fc.array(refreshEventArb, { minLength: 1, maxLength: 6 }),
        async (events) => {
          const dir = makeTempDir('sp-pbt-1-');
          let nowMs = 1_000_000;
          const { handle, closeSpy } = makeBrowserHandle();
          const launchBrowser = vi.fn(() => Promise.resolve(handle));
          const socket = new FakeCdpSocket();

          let v1MeCalls = 0;
          let expected429Ms: number | null = null;
          let nextFetchMode: 'ok' | '429' | '503' | '401' = 'ok';

          const fetchImpl: typeof globalThis.fetch = vi.fn(
            (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.includes('/v1/me')) {
              v1MeCalls += 1;
              const headers = new Headers(init?.headers);
              const auth = headers.get('Authorization') ?? '';
              // 不变量 1：旧令牌绝不能打到 /v1/me
              expect(auth).not.toBe('Bearer stale-prev-token');
              // 不变量 1：无 client-token 的半成品候选绝不能打到 /v1/me
              expect(headers.get('client-token')).toBeTruthy();

              if (nextFetchMode === '429') {
                const retrySec = expected429Ms !== null ? Math.round(expected429Ms / 1000) : 60;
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
              return Promise.resolve(
                new Response(JSON.stringify({ id: 'real-user-1', display_name: 'Real', country: 'US' }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' }
                })
              );
            }
            return Promise.resolve(new Response('{}', { status: 200 }));
          });

          const refresher = createSpotifyWebSessionRefresher({
            dataDir: dir,
            detectBrowser: () => '/usr/bin/fake-chrome',
            launchBrowser,
            createWebSocket: () => socket,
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
              case 'slow_valid_candidate_then_timeout':
                // 默认路径下无网络挂起，交由外层 timeoutMs 触发收尾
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

          // 若本次仅注入了旧/半成品候选，绝不能触发任何 /v1/me 调用
          const hasCompleteCandidate = events.some((e) => e.type === 'valid_complete_token');
          if (!hasCompleteCandidate) {
            expect(v1MeCalls).toBe(0);
          }

          // 不变量 2：收到 429 立即中止且冷却期严格 >= clampRetryAfterMs
          if (caught instanceof RateLimitedError && expected429Ms !== null) {
            const requiredCooldown = clampRetryAfterMs(expected429Ms);
            expect(caught.retryAfterMs).toBeGreaterThanOrEqual(requiredCooldown);

            // 冷却期内再次发起续期，绝不重新拉起浏览器，且复抛 RateLimitedError
            nowMs += Math.max(0, requiredCooldown - 1);
            await expect(
              refresher({ userId: 'u-pbt', spDc: 'sp-dc-pbt' })
            ).rejects.toBeInstanceOf(RateLimitedError);
            expect(launchBrowser).toHaveBeenCalledTimes(1);
          }
        }
      ),
      { seed, numRuns: 35 }
    );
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
