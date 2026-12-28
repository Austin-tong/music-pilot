import { describe, expect, it, vi } from 'vitest';
import {
  AppleMusicWebLoginManager,
  type CdpWebSocketLike,
  type SpawnedBrowserHandle
} from '../index.js';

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
      request: {
        url: 'https://amp-api.music.apple.com/v1/catalog/hk/songs/123',
        headers: {
          Authorization: 'Bearer dev_token_secret_xyz'
        }
      }
    });
    ws.emitCdpEvent('Network.requestWillBeSentExtraInfo', {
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
});
