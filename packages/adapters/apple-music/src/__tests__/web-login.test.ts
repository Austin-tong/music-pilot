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
      expect.objectContaining({ valid: true, accountLabel: 'hk' })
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
});
