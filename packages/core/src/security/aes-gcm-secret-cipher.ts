import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { SecretCipherError } from '../domain/errors.js';
import type { SecretCipher } from '../seams/secret-cipher.js';

const KEY_BYTE_LENGTH = 32;
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const VERSION_PREFIX = 'v1:';

const STRICT_BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeStrictBase64(value: string, label: string): Buffer {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !STRICT_BASE64_REGEX.test(value)
  ) {
    throw new SecretCipherError(`${label}不是合法的 Base64 编码`);
  }
  return Buffer.from(value, 'base64');
}

/**
 * 基于 AES-256-GCM 的 SecretCipher 默认实现。
 * 密文格式：v1:<base64(iv[12] || authTag[16] || ciphertext)>
 */
export class AesGcmSecretCipher implements SecretCipher {
  private readonly key: Buffer;

  constructor(key: Buffer | Uint8Array) {
    if (key.byteLength !== KEY_BYTE_LENGTH) {
      throw new SecretCipherError(
        `AES-256-GCM 密钥长度必须为 ${KEY_BYTE_LENGTH} 字节，实际为 ${key.byteLength} 字节`
      );
    }
    this.key = Buffer.from(key);
  }

  static fromBase64Key(base64Key: string): AesGcmSecretCipher {
    const trimmed = base64Key.trim();
    if (trimmed.length === 0) {
      throw new SecretCipherError('加密密钥不能为空');
    }
    return new AesGcmSecretCipher(decodeStrictBase64(trimmed, '加密密钥'));
  }

  static fromHexKey(hexKey: string): AesGcmSecretCipher {
    const trimmed = hexKey.trim();
    if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      throw new SecretCipherError('十六进制密钥必须为 64 位字符（32 字节）');
    }
    return new AesGcmSecretCipher(Buffer.from(trimmed, 'hex'));
  }

  encrypt(plaintext: string): string {
    if (plaintext.length === 0) {
      throw new SecretCipherError('待加密明文不能为空');
    }
    const iv = randomBytes(IV_BYTE_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, {
      authTagLength: AUTH_TAG_BYTE_LENGTH
    });
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final()
    ]);
    const authTag = cipher.getAuthTag();
    const payload = Buffer.concat([iv, authTag, encrypted]);
    return `${VERSION_PREFIX}${payload.toString('base64')}`;
  }

  decrypt(ciphertext: string): string {
    if (!ciphertext.startsWith(VERSION_PREFIX)) {
      throw new SecretCipherError('密文版本前缀不支持或格式已损坏');
    }
    const encoded = ciphertext.slice(VERSION_PREFIX.length);
    if (encoded.length === 0) {
      throw new SecretCipherError('密文内容为空');
    }
    const payload = decodeStrictBase64(encoded, '密文内容');
    if (payload.byteLength <= IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH) {
      throw new SecretCipherError('密文长度不足，无法校验认证标签');
    }
    const iv = payload.subarray(0, IV_BYTE_LENGTH);
    const authTag = payload.subarray(
      IV_BYTE_LENGTH,
      IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH
    );
    const encrypted = payload.subarray(IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH);

    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv, {
        authTagLength: AUTH_TAG_BYTE_LENGTH
      });
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([
        decipher.update(encrypted),
        decipher.final()
      ]);
      return decrypted.toString('utf8');
    } catch (error) {
      throw new SecretCipherError('密文解密失败：密钥不匹配或密文已被篡改', {
        cause: error
      });
    }
  }
}
