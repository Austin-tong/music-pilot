import { describe, expect, it, vi } from 'vitest';
import {
  QqMusicWebLoginManager,
  isAllowedQqDomain,
  type QqCdpWebSocketLike,
  type QqSpawnedBrowserHandle
} from '../index.js';

class FakeCdpWebSocket implements QqCdpWebSocketLike {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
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

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.emit('close', {});
  }

  emitOpen(): void {
    this.emit('open', {});
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function createFakeBrowserHandle(): QqSpawnedBrowserHandle & { closeCalls: number } {
  const handle = {
    pid: 12345,
    wsEndpoint: 'ws://127.0.0.1:9999/devtools/browser/fake',
    isAlive: () => true,
    closeCalls: 0,
    close: vi.fn(() => {
      handle.closeCalls += 1;
      return Promise.resolve();
    })
  };
  return handle;
}

describe('QqMusicWebLoginManager', () => {
  it('严格限定 qq.com 域白名单，拒绝伪造子域与后缀', () => {
    expect(isAllowedQqDomain('qq.com')).toBe(true);
    expect(isAllowedQqDomain('.qq.com')).toBe(true);
    expect(isAllowedQqDomain('y.qq.com')).toBe(true);
    expect(isAllowedQqDomain('u.y.qq.com')).toBe(true);
    expect(isAllowedQqDomain('evilqq.com')).toBe(false);
    expect(isAllowedQqDomain('qq.com.evil.com')).toBe(false);
    expect(isAllowedQqDomain('')).toBe(false);
  });

  it('未检测到浏览器时抛出 BROWSER_UNAVAILABLE', async () => {
    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => null
    });
    await expect(manager.startSession('u1')).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE'
    });
  });

  it('通过 CDP 捕获 qq.com 域 Cookie（含 wxuin / qqmusic_key）并脱敏返回 confirmed', async () => {
    const ws = new FakeCdpWebSocket();
    const browser = createFakeBrowserHandle();
    const onConfirmed = vi.fn(() => Promise.resolve(true));
    const checkAuth = vi.fn((_creds: { uin: string; qmKeyst: string }) =>
      Promise.resolve({
        valid: true,
        accountLabel: 'QQ测试用户',
        expiresAt: null
      })
    );

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browser),
      createWebSocket: () => ws,
      checkAuth,
      onConfirmed
    });

    const started = await manager.startSession('u1');
    expect(started.status).toBe('waiting');
    ws.emitOpen();

    const getCookiesCmd = ws.sent.find((cmd) => cmd['method'] === 'Network.getCookies');
    expect(getCookiesCmd).toBeDefined();

    // 先下发伪造域名 Cookie，必须被忽略
    ws.emitMessage({
      id: getCookiesCmd?.['id'],
      result: {
        cookies: [
          { name: 'uin', value: 'o99999', domain: 'evilqq.com' },
          { name: 'qm_keyst', value: 'evil-key', domain: 'qq.com.evil.com' },
          { name: 'wxuin', value: 'o00123456', domain: '.y.qq.com' },
          { name: 'qqmusic_key', value: 'Q_H_L_secret_token_value', domain: '.qq.com' }
        ]
      }
    });

    await vi.waitFor(() => {
      expect(manager.getSession('u1', started.sessionId)?.status).toBe('confirmed');
    });

    expect(checkAuth).toHaveBeenCalledTimes(1);
    const checkedCreds = checkAuth.mock.calls[0]?.[0];
    expect(checkedCreds?.uin).toBe('123456');
    expect(checkedCreds?.qmKeyst).toBe('Q_H_L_secret_token_value');
    expect(onConfirmed).toHaveBeenCalledTimes(1);

    const state = manager.getSession('u1', started.sessionId);
    expect(state?.accountLabel).toBe('QQ测试用户');
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain('Q_H_L_secret_token_value');
    expect(serialized).not.toContain('123456');
    expect(browser.closeCalls).toBe(1);
  });

  it('取消会话与 cancelUserSessions 均会关闭浏览器并标记 expired', async () => {
    const ws1 = new FakeCdpWebSocket();
    const ws2 = new FakeCdpWebSocket();
    const browser1 = createFakeBrowserHandle();
    const browser2 = createFakeBrowserHandle();
    const sockets = [ws1, ws2];
    const browsers = [browser1, browser2];

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browsers.shift()!),
      createWebSocket: () => sockets.shift()!
    });

    const s1 = await manager.startSession('u1');
    const cancelled = await manager.cancelSession('u1', s1.sessionId);
    expect(cancelled?.status).toBe('expired');
    expect(browser1.closeCalls).toBe(1);

    const s2 = await manager.startSession('u1');
    await manager.cancelUserSessions('u1');
    expect(manager.getSession('u1', s2.sessionId)?.status).toBe('expired');
    expect(browser2.closeCalls).toBe(1);
  });

  it('checkAuth 耗时超过 expiresAt 时绝不落库或翻回 confirmed', async () => {
    let nowMs = 1_000;
    const ws = new FakeCdpWebSocket();
    const browser = createFakeBrowserHandle();
    const onConfirmed = vi.fn(() => Promise.resolve(true));

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browser),
      createWebSocket: () => ws,
      timeoutMs: 5_000,
      now: () => nowMs,
      checkAuth: () => {
        nowMs = 10_000; // 超过 expiresAt (6_000)
        return Promise.resolve({ valid: true, accountLabel: 'Late', expiresAt: null });
      },
      onConfirmed
    });

    const started = await manager.startSession('u1');
    ws.emitOpen();
    ws.emitMessage({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://u.y.qq.com/cgi-bin/musicu.fcg',
          headers: {
            Cookie: 'uin=o12345; qm_keyst=secret_late_key'
          }
        }
      }
    });

    await vi.waitFor(() => {
      expect(manager.getSession('u1', started.sessionId)?.status).toBe('expired');
    });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('checkAuth 抛错时不早退、不关闭浏览器，且对外消息严格脱敏', async () => {
    const ws = new FakeCdpWebSocket();
    const browser = createFakeBrowserHandle();

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browser),
      createWebSocket: () => ws,
      checkAuth: () => Promise.reject(new Error('upstream boom qm_keyst=LEAKED_QQ_KEY_123'))
    });

    const started = await manager.startSession('u1');
    ws.emitOpen();
    ws.emitMessage({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://u.y.qq.com/cgi-bin/musicu.fcg',
          headers: {
            Cookie: 'uin=o12345; qm_keyst=LEAKED_QQ_KEY_123'
          }
        }
      }
    });

    await vi.waitFor(() => {
      const state = manager.getSession('u1', started.sessionId);
      expect(state?.status).toBe('waiting');
      expect(state?.message).toContain('暂未通过');
    });
    const state = manager.getSession('u1', started.sessionId);
    expect(JSON.stringify(state)).not.toContain('LEAKED_QQ_KEY_123');
    expect(browser.closeCalls).toBe(0);
  });

  it('先捕获失效旧 Cookie 不早退、同凭证不重复校验，Cookie 更新后自动重校并连接', async () => {
    const ws = new FakeCdpWebSocket();
    const browser = createFakeBrowserHandle();
    const onConfirmed = vi.fn(() => Promise.resolve(true));
    const checkAuth = vi.fn((creds: { uin: string; qmKeyst: string }) =>
      Promise.resolve(
        creds.qmKeyst === 'STALE_KEY'
          ? {
              valid: false,
              accountLabel: null,
              expiresAt: null,
              reason: 'QQ 音乐授权已失效，请重新连接'
            }
          : { valid: true, accountLabel: 'QQ测试用户', expiresAt: null }
      )
    );

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browser),
      createWebSocket: () => ws,
      checkAuth,
      onConfirmed
    });

    const started = await manager.startSession('u1');
    ws.emitOpen();

    const emitCookie = (requestId: string, cookie: string): void => {
      ws.emitMessage({
        method: 'Network.requestWillBeSent',
        params: {
          requestId,
          request: {
            url: 'https://u.y.qq.com/cgi-bin/musicu.fcg',
            headers: { Cookie: cookie }
          }
        }
      });
    };

    emitCookie('r1', 'uin=o0012345; qm_keyst=STALE_KEY');

    await vi.waitFor(() => {
      expect(checkAuth).toHaveBeenCalledTimes(1);
    });
    const waitingState = manager.getSession('u1', started.sessionId);
    expect(waitingState?.status).toBe('waiting');
    expect(waitingState?.message).toContain('QQ 音乐授权已失效，请重新连接');
    expect(browser.closeCalls).toBe(0);
    expect(onConfirmed).not.toHaveBeenCalled();

    // 同一份失效凭证再次出现：不得重复校验
    emitCookie('r2', 'uin=o0012345; qm_keyst=STALE_KEY');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(checkAuth).toHaveBeenCalledTimes(1);

    // 用户完成登录后 Cookie 变化：自动重新校验并连接
    emitCookie('r3', 'uin=o0012345; qm_keyst=FRESH_KEY');
    await vi.waitFor(() => {
      expect(manager.getSession('u1', started.sessionId)?.status).toBe('confirmed');
    });
    expect(checkAuth).toHaveBeenCalledTimes(2);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    const confirmedState = manager.getSession('u1', started.sessionId);
    expect(JSON.stringify(confirmedState)).not.toContain('FRESH_KEY');
    expect(JSON.stringify(confirmedState)).not.toContain('STALE_KEY');
    expect(browser.closeCalls).toBe(1);
  });

  it('checkAuth 校验期间浏览器窗口关闭且最终校验无效时，立即收敛 expired 并清理资源', async () => {
    const ws = new FakeCdpWebSocket();
    const browser = createFakeBrowserHandle();
    const onConfirmed = vi.fn(() => Promise.resolve(true));
    let enteredCheck!: () => void;
    let releaseCheck!: () => void;
    const checkEntered = new Promise<void>((resolveEnter) => {
      enteredCheck = resolveEnter;
    });
    const checkGate = new Promise<void>((resolveRelease) => {
      releaseCheck = resolveRelease;
    });

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browser),
      createWebSocket: () => ws,
      checkAuth: async () => {
        enteredCheck();
        await checkGate;
        return {
          valid: false,
          accountLabel: null,
          expiresAt: null,
          reason: 'QQ 音乐授权已失效，请重新连接'
        };
      },
      onConfirmed
    });

    const started = await manager.startSession('u1');
    ws.emitOpen();
    ws.emitMessage({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://u.y.qq.com/cgi-bin/musicu.fcg',
          headers: { Cookie: 'uin=o0012345; qm_keyst=INVALID_WHILE_CLOSING' }
        }
      }
    });

    await checkEntered;
    // 校验尚未结束时用户关闭浏览器窗口
    ws.close();
    releaseCheck();

    await vi.waitFor(() => {
      expect(manager.getSession('u1', started.sessionId)?.status).toBe('expired');
    });
    const state = manager.getSession('u1', started.sessionId);
    expect(state?.message).toContain('浏览器窗口已关闭，登录尚未完成');
    expect(state?.message).toContain('QQ 音乐授权已失效，请重新连接');
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(browser.closeCalls).toBe(1);
  });

  it('checkAuth 上游临时抛错不永久拉黑指纹，退避冷却后上游恢复可自动重校并连接', async () => {
    let nowMs = 10_000;
    let shouldFail = true;
    const ws = new FakeCdpWebSocket();
    const browser = createFakeBrowserHandle();
    const onConfirmed = vi.fn(() => Promise.resolve(true));
    const checkAuth = vi.fn(() => {
      if (shouldFail) {
        return Promise.reject(new Error('HTTP 503 temporary upstream failure'));
      }
      return Promise.resolve({
        valid: true,
        accountLabel: 'RecoveredUser',
        expiresAt: null
      });
    });

    const manager = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browser),
      createWebSocket: () => ws,
      now: () => nowMs,
      checkAuth,
      onConfirmed
    });

    const started = await manager.startSession('u1');
    ws.emitOpen();

    const emitCookie = (requestId: string): void => {
      ws.emitMessage({
        method: 'Network.requestWillBeSent',
        params: {
          requestId,
          request: {
            url: 'https://u.y.qq.com/cgi-bin/musicu.fcg',
            headers: { Cookie: 'uin=o0012345; qm_keyst=VALID_TEMP_ERR_KEY' }
          }
        }
      });
    };

    emitCookie('r1');
    await vi.waitFor(() => {
      expect(checkAuth).toHaveBeenCalledTimes(1);
      expect(manager.getSession('u1', started.sessionId)?.status).toBe('waiting');
    });
    expect(browser.closeCalls).toBe(0);

    // 退避冷却期内重复出现同一 Cookie，不立即重打上游
    nowMs += 1_000;
    emitCookie('r2');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(checkAuth).toHaveBeenCalledTimes(1);

    // 冷却期过后且上游恢复，同一份有效 Cookie 自动重校成功
    shouldFail = false;
    nowMs += 3_000;
    emitCookie('r3');
    await vi.waitFor(() => {
      expect(manager.getSession('u1', started.sessionId)?.status).toBe('confirmed');
    });
    expect(checkAuth).toHaveBeenCalledTimes(2);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    const state = manager.getSession('u1', started.sessionId);
    expect(state?.accountLabel).toBe('RecoveredUser');
    expect(JSON.stringify(state)).not.toContain('VALID_TEMP_ERR_KEY');
    expect(browser.closeCalls).toBe(1);
  });
});
