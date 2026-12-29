import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AppleMusicWebLoginManager,
  type CdpWebSocketLike,
  type SpawnedBrowserHandle
} from '../index.js';
import { defaultLaunchBrowser } from '../web-login.js';

class FakeCdpWebSocket implements CdpWebSocketLike {
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.emit('close', {});
  }

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: string, listener: ((event: { data: unknown }) => void) | ((event: unknown) => void) | (() => void)): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (event?: unknown) => void);
    this.listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    const list = this.listeners.get(type) ?? [];
    for (const listener of list) {
      listener(event);
    }
  }

  emitCdpEvent(method: string, params: Record<string, unknown>): void {
    this.emit('message', {
      data: JSON.stringify({ method, params })
    });
  }

  emitCdpResult(id: number, result: Record<string, unknown>): void {
    this.emit('message', {
      data: JSON.stringify({ id, result })
    });
  }
}

describe('AppleMusicWebLoginManager', () => {
  it('启动会话 -> CDP 捕获 Authorization / Music-User-Token / storefront -> 自动校验落库并关闭浏览器', async () => {
    const ws = new FakeCdpWebSocket();
    const closeSpy = vi.fn(() => Promise.resolve());
    const confirmedSpy = vi.fn();
    const browserHandle: SpawnedBrowserHandle = {
      pid: 4242,
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/fake',
      close: closeSpy
    };

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      launchBrowser: vi.fn(() => Promise.resolve(browserHandle)),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      checkAuth: vi.fn(() =>
        Promise.resolve({ valid: true, accountLabel: 'hk', expiresAt: null })
      ),
      onConfirmed: confirmedSpy
    });

    const startState = await manager.startSession('user-1');
    expect(startState.status).toBe('waiting');
    expect(startState.message).toContain('Apple Music');

    ws.emit('open', {});
    expect(ws.sent.some((cmd) => cmd['method'] === 'Target.setAutoAttach')).toBe(true);

    // 模拟 CDP 挂载页面并捕获请求头
    ws.emitCdpEvent('Target.attachedToTarget', {
      sessionId: 'page-1',
      targetInfo: { type: 'page', url: 'https://music.apple.com/hk/listen-now' }
    });
    ws.emitCdpEvent('Network.requestWillBeSent', {
      requestId: 'req-hk-1',
      request: {
        url: 'https://amp-api.music.apple.com/v1/catalog/hk/songs/123',
        headers: {
          Authorization: 'Bearer dev_token_secret_xyz'
        }
      }
    });
    ws.emitCdpEvent('Network.requestWillBeSentExtraInfo', {
      requestId: 'req-hk-1',
      headers: {
        'Music-User-Token': 'media_user_secret_abc'
      }
    });

    // 等待异步 finalize 完成
    await vi.waitFor(() => {
      const state = manager.getSession('user-1', startState.sessionId);
      expect(state?.status).toBe('confirmed');
    });

    const finalState = manager.getSession('user-1', startState.sessionId);
    expect(finalState?.storefront).toBe('hk');
    expect(JSON.stringify(finalState)).not.toContain('dev_token_secret_xyz');
    expect(JSON.stringify(finalState)).not.toContain('media_user_secret_abc');
    expect(confirmedSpy).toHaveBeenCalledTimes(1);
    expect(confirmedSpy).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        developerToken: 'dev_token_secret_xyz',
        mediaUserToken: 'media_user_secret_abc',
        storefront: 'hk'
      }),
      expect.objectContaining({ valid: true, accountLabel: 'hk' }),
      expect.objectContaining({ initialSnapshot: null })
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(ws.closed).toBe(true);
  });

  it('无可用浏览器时抛出 BROWSER_UNAVAILABLE', async () => {
    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => null
    });

    await expect(manager.startSession('user-1')).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE'
    });
  });

  it('取消登录与超时均精准清理浏览器进程', async () => {
    const ws1 = new FakeCdpWebSocket();
    const closeSpy1 = vi.fn(() => Promise.resolve());
    const manager1 = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 1001, wsEndpoint: 'ws://127.0.0.1:1/a', close: closeSpy1 })
      ),
      createWebSocket: () => ws1,
      nudgeDelayMs: 0
    });

    const s1 = await manager1.startSession('user-1');
    const cancelled = await manager1.cancelSession('user-1', s1.sessionId);
    expect(cancelled?.status).toBe('expired');
    expect(closeSpy1).toHaveBeenCalledTimes(1);

    const ws2 = new FakeCdpWebSocket();
    const closeSpy2 = vi.fn(() => Promise.resolve());
    const manager2 = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 1002, wsEndpoint: 'ws://127.0.0.1:1/b', close: closeSpy2 })
      ),
      createWebSocket: () => ws2,
      timeoutMs: 30,
      nudgeDelayMs: 0
    });

    const s2 = await manager2.startSession('user-1');
    await vi.waitFor(() => {
      expect(manager2.getSession('user-1', s2.sessionId)?.status).toBe('expired');
    });
    expect(closeSpy2).toHaveBeenCalledTimes(1);
  });

  it('回归 P1-1a：手动保存 jp 后，迟到的网页捕获 us 不得覆盖新凭据', async () => {
    const ws = new FakeCdpWebSocket();
    let currentSnapshot: { id: string; updatedAt: number; credentials: string } | null = null;
    let resolveCheckAuth!: (v: { valid: boolean; accountLabel: string; expiresAt: null }) => void;
    const confirmedSpy = vi.fn();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 2001, wsEndpoint: 'ws://127.0.0.1:2/a', close: () => Promise.resolve() })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      getAccountSnapshot: () => currentSnapshot,
      checkAuth: () =>
        new Promise((resolve) => {
          resolveCheckAuth = resolve;
        }),
      onConfirmed: confirmedSpy
    });

    const session = await manager.startSession('user-1');
    ws.emit('open', {});
    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api.music.apple.com/v1/catalog/us/songs/1',
        headers: {
          Authorization: 'Bearer stale_dev',
          'Music-User-Token': 'stale_mut'
        }
      }
    });

    // 校验尚未完成时，用户手动保存了 jp 凭据
    currentSnapshot = { id: 'acc-jp', updatedAt: Date.now() + 100, credentials: '{"storefront":"jp"}' };
    resolveCheckAuth({ valid: true, accountLabel: 'us', expiresAt: null });

    await vi.waitFor(() => {
      expect(manager.getSession('user-1', session.sessionId)?.status).toBe('failed');
    });
    expect(confirmedSpy).not.toHaveBeenCalled();
    expect(manager.getSession('user-1', session.sessionId)?.message).toContain('保留最新连接');
  });

  it('回归 P1-1b：取消后迟到的校验结果不得翻回 confirmed 且绝不写库', async () => {
    const ws = new FakeCdpWebSocket();
    let resolveCheckAuth!: (v: { valid: boolean; accountLabel: string; expiresAt: null }) => void;
    const confirmedSpy = vi.fn();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 2002, wsEndpoint: 'ws://127.0.0.1:2/b', close: () => Promise.resolve() })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      checkAuth: () =>
        new Promise((resolve) => {
          resolveCheckAuth = resolve;
        }),
      onConfirmed: confirmedSpy
    });

    const session = await manager.startSession('user-1');
    ws.emit('open', {});
    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api.music.apple.com/v1/catalog/us/songs/1',
        headers: {
          Authorization: 'Bearer cancelled_dev',
          'Music-User-Token': 'cancelled_mut'
        }
      }
    });

    // 取消正在等待的会话，然后让 checkAuth 迟到返回 valid: true
    await manager.cancelSession('user-1', session.sessionId);
    resolveCheckAuth({ valid: true, accountLabel: 'us', expiresAt: null });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(manager.getSession('user-1', session.sessionId)?.status).toBe('expired');
    expect(confirmedSpy).not.toHaveBeenCalled();
  });

  it('回归 P1-3：并发取消与停服共享并等待同一个 cleanupPromise 直至忽略 SIGTERM 的进程退出', async () => {
    const ws = new FakeCdpWebSocket();
    let childExited = false;
    let closeInvocations = 0;
    let releaseKill!: () => void;

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({
          pid: 3003,
          wsEndpoint: 'ws://127.0.0.1:3/c',
          close: () => {
            closeInvocations += 1;
            return new Promise<void>((resolve) => {
              releaseKill = () => {
                childExited = true;
                resolve();
              };
            });
          }
        })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0
    });

    const session = await manager.startSession('user-1');
    let cancelDone = false;
    let closeAllDone = false;

    const pCancel = manager.cancelSession('user-1', session.sessionId).then(() => {
      cancelDone = true;
    });
    const pCloseAll = manager.closeAll().then(() => {
      closeAllDone = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    // 进程尚未退出时，cancel 与 closeAll 都必须仍在等待同一个 cleanupPromise
    expect(closeInvocations).toBe(1);
    expect(childExited).toBe(false);
    expect(cancelDone).toBe(false);
    expect(closeAllDone).toBe(false);

    releaseKill();
    await Promise.all([pCancel, pCloseAll]);
    expect(childExited).toBe(true);
    expect(cancelDone).toBe(true);
    expect(closeAllDone).toBe(true);
  });

  it('真机根因 1/2：amp-api-edge.music.apple.com + Media-User-Token 请求头捕获成功并落盘', async () => {
    const ws = new FakeCdpWebSocket();
    const closeSpy = vi.fn(() => Promise.resolve());
    const confirmedSpy = vi.fn();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 5001, wsEndpoint: 'ws://127.0.0.1:5001/fake', close: closeSpy })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      checkAuth: vi.fn(() =>
        Promise.resolve({ valid: true, accountLabel: 'us', expiresAt: null })
      ),
      onConfirmed: confirmedSpy
    });

    const startState = await manager.startSession('user-edge');
    ws.emit('open', {});

    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-edge.music.apple.com/v1/me/storefront',
        headers: {
          authorization: 'Bearer edge_dev_secret_123',
          'media-user-token': 'edge_media_user_secret_456'
        }
      }
    });

    await vi.waitFor(() => {
      expect(manager.getSession('user-edge', startState.sessionId)?.status).toBe('confirmed');
    });

    expect(confirmedSpy).toHaveBeenCalledTimes(1);
    expect(confirmedSpy).toHaveBeenCalledWith(
      'user-edge',
      expect.objectContaining({
        developerToken: 'edge_dev_secret_123',
        mediaUserToken: 'edge_media_user_secret_456',
        storefront: 'us'
      }),
      expect.objectContaining({ valid: true, accountLabel: 'us' }),
      expect.objectContaining({ initialSnapshot: null })
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('真机根因 1/2：cookie 请求头解析独立 media-user-token 且拒绝非 Apple 域名', async () => {
    const ws = new FakeCdpWebSocket();
    const confirmedSpy = vi.fn();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 5002, wsEndpoint: 'ws://127.0.0.1:5002/fake', close: () => Promise.resolve() })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      checkAuth: vi.fn(() =>
        Promise.resolve({ valid: true, accountLabel: 'jp', expiresAt: null })
      ),
      onConfirmed: confirmedSpy
    });

    const startState = await manager.startSession('user-cookie');
    ws.emit('open', {});

    // 非 Apple 域名不得被捕获
    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-edge.evil.example.com/v1/catalog/jp/songs/1',
        headers: {
          Authorization: 'Bearer evil_dev',
          'Media-User-Token': 'evil_mut'
        }
      }
    });
    expect(confirmedSpy).not.toHaveBeenCalled();

    // 真实边缘域 + URL 编码 cookie（含干扰键名 x-media-user-token）
    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-media.music.apple.com/v1/catalog/jp/songs/1',
        headers: {
          Authorization: 'Bearer real_dev_token',
          cookie: 'x-media-user-token=wrong; media-user-token=encoded%2Btok%3D%3D; other=1'
        }
      }
    });

    await vi.waitFor(() => {
      expect(manager.getSession('user-cookie', startState.sessionId)?.status).toBe('confirmed');
    });

    expect(confirmedSpy).toHaveBeenCalledTimes(1);
    expect(confirmedSpy).toHaveBeenCalledWith(
      'user-cookie',
      expect.objectContaining({
        developerToken: 'real_dev_token',
        mediaUserToken: 'encoded+tok==',
        storefront: 'jp'
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('真机根因 1：Network.getCookies 返回 media-user-token + 已有 Authorization 无需等跳转即捕获成功', async () => {
    const ws = new FakeCdpWebSocket();
    const confirmedSpy = vi.fn();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 5003, wsEndpoint: 'ws://127.0.0.1:5003/fake', close: () => Promise.resolve() })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 60_000,
      checkAuth: vi.fn(() =>
        Promise.resolve({ valid: true, accountLabel: 'us', expiresAt: null })
      ),
      onConfirmed: confirmedSpy
    });

    const startState = await manager.startSession('user-poll');
    ws.emit('open', {});

    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-edge.music.apple.com/v1/catalog/us/recommendations',
        headers: {
          Authorization: 'Bearer bearer_from_home'
        }
      }
    });

    const getCookiesCmd = ws.sent.find((cmd) => cmd['method'] === 'Network.getCookies');
    expect(getCookiesCmd).toBeDefined();
    expect(getCookiesCmd?.['params']).toEqual({
      urls: [
        'https://music.apple.com',
        'https://amp-api.music.apple.com',
        'https://amp-api-edge.music.apple.com'
      ]
    });

    ws.emitCdpResult(getCookiesCmd?.['id'] as number, {
      cookies: [
        { name: 'other', value: 'skip' },
        { name: 'media-user-token', value: 'cookie_mut_secret_789' }
      ]
    });

    await vi.waitFor(() => {
      expect(manager.getSession('user-poll', startState.sessionId)?.status).toBe('confirmed');
    });

    expect(confirmedSpy).toHaveBeenCalledTimes(1);
    expect(confirmedSpy).toHaveBeenCalledWith(
      'user-poll',
      expect.objectContaining({
        developerToken: 'bearer_from_home',
        mediaUserToken: 'cookie_mut_secret_789',
        storefront: 'us'
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('真机根因 3：open 时通过 Target.getTargets 主动附加已存在页面，并为 worker/iframe/service_worker 启用 Network.enable', async () => {
    const ws = new FakeCdpWebSocket();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 5004, wsEndpoint: 'ws://127.0.0.1:5004/fake', close: () => Promise.resolve() })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0
    });

    const startState = await manager.startSession('user-targets');
    ws.emit('open', {});

    const getTargetsCmd = ws.sent.find((cmd) => cmd['method'] === 'Target.getTargets');
    expect(getTargetsCmd).toBeDefined();

    ws.emitCdpResult(getTargetsCmd?.['id'] as number, {
      targetInfos: [
        { targetId: 'page-existing-1', type: 'page', url: 'https://music.apple.com/us/home' },
        { targetId: 'bg-ext-1', type: 'background_page', url: 'chrome-extension://abc' }
      ]
    });

    const attachCmd = ws.sent.find(
      (cmd) =>
        cmd['method'] === 'Target.attachToTarget' &&
        (cmd['params'] as Record<string, unknown> | undefined)?.['targetId'] === 'page-existing-1'
    );
    expect(attachCmd).toBeDefined();
    expect(attachCmd?.['params']).toEqual({ targetId: 'page-existing-1', flatten: true });

    ws.emitCdpEvent('Target.attachedToTarget', {
      sessionId: 'sess-worker',
      targetInfo: { targetId: 'worker-1', type: 'service_worker', url: 'https://music.apple.com/sw.js' }
    });
    ws.emitCdpEvent('Target.attachedToTarget', {
      sessionId: 'sess-iframe',
      targetInfo: { targetId: 'iframe-1', type: 'iframe', url: 'https://music.apple.com/frame' }
    });

    expect(
      ws.sent.some((cmd) => cmd['method'] === 'Network.enable' && cmd['sessionId'] === 'sess-worker')
    ).toBe(true);
    expect(
      ws.sent.some((cmd) => cmd['method'] === 'Page.enable' && cmd['sessionId'] === 'sess-worker')
    ).toBe(false);
    expect(
      ws.sent.some((cmd) => cmd['method'] === 'Network.enable' && cmd['sessionId'] === 'sess-iframe')
    ).toBe(true);

    await manager.cancelSession('user-targets', startState.sessionId);
  });

  it('回归 #50a：启动耗时 180ms（timeoutMs=300ms）且不轮询，checkAuth 在 expiresAt+60ms 返回 -> onConfirmed 0 次且终态 expired', async () => {
    let fakeNow = 1_000;
    const ws = new FakeCdpWebSocket();
    const confirmedSpy = vi.fn();
    let resolveCheckAuth!: (v: { valid: boolean; accountLabel: string; expiresAt: null }) => void;

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        fakeNow += 180;
        return { pid: 6001, wsEndpoint: 'ws://127.0.0.1:6001/a', close: () => Promise.resolve() };
      },
      createWebSocket: () => ws,
      timeoutMs: 300,
      nudgeDelayMs: 0,
      now: () => fakeNow,
      checkAuth: () =>
        new Promise((resolve) => {
          resolveCheckAuth = resolve;
        }),
      onConfirmed: confirmedSpy
    });

    const session = await manager.startSession('user-50a');
    expect(session.expiresAt).toBe(1_300);

    ws.emit('open', {});
    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-edge.music.apple.com/v1/catalog/us/songs/1',
        headers: {
          Authorization: 'Bearer dev_50a',
          'Media-User-Token': 'mut_50a'
        }
      }
    });

    // 模拟不轮询 getSession，校验直到 expiresAt + 60ms 才返回成功
    fakeNow = session.expiresAt + 60;
    resolveCheckAuth({ valid: true, accountLabel: 'us', expiresAt: null });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(confirmedSpy).toHaveBeenCalledTimes(0);
    const finalState = manager.getSession('user-50a', session.sessionId);
    expect(finalState?.status).toBe('expired');
    expect(finalState?.message).toContain('一键打开网页登录');
  });

  it('回归 #50b（对照）：启动耗时 180ms（timeoutMs=300ms），checkAuth 在 expiresAt-60ms 返回 -> onConfirmed 1 次且终态 confirmed', async () => {
    let fakeNow = 2_000;
    const ws = new FakeCdpWebSocket();
    const confirmedSpy = vi.fn();
    let resolveCheckAuth!: (v: { valid: boolean; accountLabel: string; expiresAt: null }) => void;

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        fakeNow += 180;
        return { pid: 6002, wsEndpoint: 'ws://127.0.0.1:6002/b', close: () => Promise.resolve() };
      },
      createWebSocket: () => ws,
      timeoutMs: 300,
      nudgeDelayMs: 0,
      now: () => fakeNow,
      checkAuth: () =>
        new Promise((resolve) => {
          resolveCheckAuth = resolve;
        }),
      onConfirmed: confirmedSpy
    });

    const session = await manager.startSession('user-50b');
    expect(session.expiresAt).toBe(2_300);

    ws.emit('open', {});
    ws.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-edge.music.apple.com/v1/catalog/us/songs/1',
        headers: {
          Authorization: 'Bearer dev_50b',
          'Media-User-Token': 'mut_50b'
        }
      }
    });

    fakeNow = session.expiresAt - 60;
    resolveCheckAuth({ valid: true, accountLabel: 'us', expiresAt: null });

    await vi.waitFor(() => {
      expect(manager.getSession('user-50b', session.sessionId)?.status).toBe('confirmed');
    });

    expect(confirmedSpy).toHaveBeenCalledTimes(1);
  });

  it('回归 ExtraInfo 域名过滤 P1：evil.example.com 被忽略，amp-api-edge.music.apple.com（requestId 或 :authority）正常捕获', async () => {
    const ws = new FakeCdpWebSocket();
    const confirmedSpy = vi.fn();

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 7001, wsEndpoint: 'ws://127.0.0.1:7001/a', close: () => Promise.resolve() })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      checkAuth: vi.fn(() =>
        Promise.resolve({ valid: true, accountLabel: 'us', expiresAt: null })
      ),
      onConfirmed: confirmedSpy
    });

    const session = await manager.startSession('user-extrainfo');
    ws.emit('open', {});

    // 1) 非 Apple 域名的 ExtraInfo（即使带伪造 Authorization 与 Media-User-Token）必须被完全忽略
    ws.emitCdpEvent('Network.requestWillBeSent', {
      requestId: 'req-evil-1',
      request: {
        url: 'https://evil.example.com/collect',
        headers: {}
      }
    });
    ws.emitCdpEvent('Network.requestWillBeSentExtraInfo', {
      requestId: 'req-evil-1',
      headers: {
        ':authority': 'evil.example.com',
        Authorization: 'Bearer evil_dev_token',
        'Media-User-Token': 'evil_mut_token',
        cookie: 'media-user-token=evil_cookie_token'
      }
    });
    ws.emitCdpEvent('Network.requestWillBeSentExtraInfo', {
      requestId: 'req-unknown',
      headers: {
        host: 'tracker.evil.example.com:443',
        Authorization: 'Bearer evil_dev_token_2',
        'Media-User-Token': 'evil_mut_token_2'
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(confirmedSpy).not.toHaveBeenCalled();
    expect(manager.getSession('user-extrainfo', session.sessionId)?.status).toBe('waiting');

    // 2) 允许域名：通过已记录 requestId 捕获 Authorization，通过 :authority 捕获 Media-User-Token
    ws.emitCdpEvent('Network.requestWillBeSent', {
      requestId: 'req-edge-1',
      request: {
        url: 'https://amp-api-edge.music.apple.com/v1/me/storefront',
        headers: {}
      }
    });
    ws.emitCdpEvent('Network.requestWillBeSentExtraInfo', {
      requestId: 'req-edge-1',
      headers: {
        Authorization: 'Bearer edge_real_dev_token'
      }
    });
    ws.emitCdpEvent('Network.requestWillBeSentExtraInfo', {
      requestId: 'req-edge-authority-only',
      headers: {
        ':authority': 'amp-api-edge.music.apple.com:443',
        'Media-User-Token': 'edge_real_mut_token'
      }
    });

    await vi.waitFor(() => {
      expect(manager.getSession('user-extrainfo', session.sessionId)?.status).toBe('confirmed');
    });

    expect(confirmedSpy).toHaveBeenCalledTimes(1);
    expect(confirmedSpy).toHaveBeenCalledWith(
      'user-extrainfo',
      expect.objectContaining({
        developerToken: 'edge_real_dev_token',
        mediaUserToken: 'edge_real_mut_token',
        storefront: 'us'
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('回归旧端口：defaultLaunchBrowser 启动前清理旧 DevToolsActivePort，保留登录态文件并返回新端口，关闭后清理端口文件', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'mp-apple-stale-port-'));
    const userDataDir = join(tempRoot, 'profile');
    const cookiesFile = join(userDataDir, 'Cookies');
    const portFile = join(userDataDir, 'DevToolsActivePort');
    const fakeBrowserPath = join(tempRoot, 'fake-browser.mjs');
    const abortController = new AbortController();

    try {
      // 模拟持久化目录中已有登录态 Cookies 与上一次遗留的死端口文件
      writeFileSync(fakeBrowserPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const userDataArg = process.argv.find((arg) => arg.startsWith('--user-data-dir='));
const dir = userDataArg ? userDataArg.slice('--user-data-dir='.length) : '';
setTimeout(() => {
  if (dir) {
    writeFileSync(join(dir, 'DevToolsActivePort'), '59999\\n/devtools/browser/new-session\\n', 'utf8');
  }
  process.stderr.write('DevTools listening on ws://127.0.0.1:59999/devtools/browser/new-session\\n');
}, 300);
const keepAlive = setTimeout(() => {}, 10000);
process.on('SIGTERM', () => {
  clearTimeout(keepAlive);
  process.exit(0);
});
`, 'utf8');
      chmodSync(fakeBrowserPath, 0o755);

      const { mkdirSync } = await import('node:fs');
      mkdirSync(userDataDir, { recursive: true });
      writeFileSync(cookiesFile, 'preserved-cookie-data', 'utf8');
      writeFileSync(portFile, '54536\n/devtools/browser/stale-dead-session\n', 'utf8');
      const staleTime = new Date(Date.now() - 5_000);
      utimesSync(portFile, staleTime, staleTime);

      const startedAt = Date.now();
      const handle = await defaultLaunchBrowser({
        executablePath: fakeBrowserPath,
        userDataDir,
        targetUrl: 'https://music.apple.com',
        signal: abortController.signal
      });
      const elapsedMs = Date.now() - startedAt;

      expect(handle.wsEndpoint).toBe('ws://127.0.0.1:59999/devtools/browser/new-session');
      expect(handle.wsEndpoint).not.toContain('54536');
      expect(elapsedMs).toBeGreaterThanOrEqual(250);
      expect(handle.isAlive?.()).toBe(true);
      expect(readFileSync(cookiesFile, 'utf8')).toBe('preserved-cookie-data');

      await handle.close();
      expect(existsSync(portFile)).toBe(false);
      expect(readFileSync(cookiesFile, 'utf8')).toBe('preserved-cookie-data');
    } finally {
      abortController.abort();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('回归瞬态竞争：首次 WebSocket 在 open 前 error，第 2 次重试 open 成功且不误报 failed 并完成捕获', async () => {
    const sockets: FakeCdpWebSocket[] = [];
    const confirmedSpy = vi.fn();
    const closeSpy = vi.fn(() => Promise.resolve());

    const manager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/usr/bin/chromium',
      launchBrowser: vi.fn(() =>
        Promise.resolve({
          pid: 8001,
          wsEndpoint: 'ws://127.0.0.1:59999/devtools/browser/retry',
          isAlive: () => true,
          close: closeSpy
        })
      ),
      createWebSocket: () => {
        const ws = new FakeCdpWebSocket();
        sockets.push(ws);
        return ws;
      },
      nudgeDelayMs: 0,
      checkAuth: vi.fn(() =>
        Promise.resolve({ valid: true, accountLabel: 'us', expiresAt: null })
      ),
      onConfirmed: confirmedSpy
    });

    const session = await manager.startSession('user-ws-retry');
    expect(sockets).toHaveLength(1);

    // 模拟新端口刚写入但 listener 尚未 accept 完毕，触发瞬态 error + close
    sockets[0]?.emit('error', new Error('ECONNREFUSED'));
    sockets[0]?.emit('close', {});

    // 重试等待期间会话必须保持 waiting，绝不得误报 failed/expired
    expect(manager.getSession('user-ws-retry', session.sessionId)?.status).toBe('waiting');
    expect(closeSpy).not.toHaveBeenCalled();

    // 等待 200ms 后的第 2 次连接建立
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(2);
    }, { timeout: 1_000 });

    const secondWs = sockets[1]!;
    secondWs.emit('open', {});
    secondWs.emitCdpEvent('Network.requestWillBeSent', {
      request: {
        url: 'https://amp-api-edge.music.apple.com/v1/catalog/us/songs/1',
        headers: {
          Authorization: 'Bearer retry_dev_token',
          'Media-User-Token': 'retry_mut_token'
        }
      }
    });

    await vi.waitFor(() => {
      expect(manager.getSession('user-ws-retry', session.sessionId)?.status).toBe('confirmed');
    });

    expect(confirmedSpy).toHaveBeenCalledTimes(1);
    expect(confirmedSpy).toHaveBeenCalledWith(
      'user-ws-retry',
      expect.objectContaining({
        developerToken: 'retry_dev_token',
        mediaUserToken: 'retry_mut_token',
        storefront: 'us'
      }),
      expect.anything(),
      expect.anything()
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
