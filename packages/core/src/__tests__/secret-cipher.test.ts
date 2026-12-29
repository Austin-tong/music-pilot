import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AesGcmSecretCipher, SecretCipherError } from '../index.js';

describe('AesGcmSecretCipher (SecretCipher Seam)', () => {
  it('加密与解密往返一致，且带 v1: 版本前缀与随机 IV', () => {
    const cipher = new AesGcmSecretCipher(randomBytes(32));
    const plaintext = JSON.stringify({
      cookie: 'sessionid=secret-value-123',
      musicUserToken: 'mut-xyz-789'
    });

    const first = cipher.encrypt(plaintext);
    const second = cipher.encrypt(plaintext);

    expect(first.startsWith('v1:')).toBe(true);
    expect(second.startsWith('v1:')).toBe(true);
    expect(first).not.toBe(second);
    expect(cipher.decrypt(first)).toBe(plaintext);
    expect(cipher.decrypt(second)).toBe(plaintext);
  });

  it('错密钥解密必须抛错', () => {
    const cipherA = new AesGcmSecretCipher(randomBytes(32));
    const cipherB = new AesGcmSecretCipher(randomBytes(32));

    const encrypted = cipherA.encrypt('super-secret-token');
    expect(() => cipherB.decrypt(encrypted)).toThrow(SecretCipherError);
  });

  it('篡改密文或认证标签后解密必须抛错', () => {
    const cipher = new AesGcmSecretCipher(randomBytes(32));
    const encrypted = cipher.encrypt('sensitive-credential');
    const raw = Buffer.from(encrypted.slice('v1:'.length), 'base64');
    const lastIndex = raw.byteLength - 1;
    raw[lastIndex] = (raw[lastIndex] ?? 0) ^ 0xff;
    const tampered = `v1:${raw.toString('base64')}`;

    expect(() => cipher.decrypt(tampered)).toThrow(SecretCipherError);
  });

  it('拒绝非法密钥长度、损坏前缀与非严格 Base64 字符', () => {
    expect(() => new AesGcmSecretCipher(randomBytes(16))).toThrow(
      SecretCipherError
    );
    const cipher = AesGcmSecretCipher.fromHexKey('ab'.repeat(32));
    expect(() => cipher.decrypt('v2:invalid')).toThrow(SecretCipherError);
    expect(() => cipher.decrypt('plaintext')).toThrow(SecretCipherError);
    expect(() => cipher.decrypt('v1:AAAA!@#$')).toThrow(SecretCipherError);
    expect(() => cipher.decrypt('v1:AAA')).toThrow(SecretCipherError);
    expect(() => cipher.decrypt('v1:AA==AA==')).toThrow(SecretCipherError);
    expect(() => AesGcmSecretCipher.fromBase64Key('invalid-key!@#')).toThrow(
      SecretCipherError
    );
    expect(() =>
      AesGcmSecretCipher.fromBase64Key(randomBytes(32).toString('base64') + ' ')
    ).not.toThrow();
    expect(() =>
      AesGcmSecretCipher.fromBase64Key(
        Buffer.alloc(32, 0xfb).toString('base64').replace(/\+/g, '-')
      )
    ).toThrow(SecretCipherError);
  });
});
