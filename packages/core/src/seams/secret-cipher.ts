/**
 * Seam 6：凭据加解密接口。
 * 默认实现为 AES-256-GCM（带版本前缀），未来可平滑切换至云端 KMS。
 */
export interface SecretCipher {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}
