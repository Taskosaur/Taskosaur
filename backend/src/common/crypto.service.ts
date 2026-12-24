import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';
import { PUBLISHED_ENCRYPTION_KEYS } from './required-secrets';

@Injectable()
export class CryptoService {
  private readonly algorithm = 'aes-256-gcm';
  private readonly secretKey: Buffer;
  // Never used to encrypt. Values written before the instance had a key of its
  // own must still open, or setting a proper key would lose them.
  private readonly publishedKeys: Buffer[];

  constructor() {
    const configured = process.env.ENCRYPTION_KEY?.trim();
    if (!configured) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('ENCRYPTION_KEY must be set in production');
      }
      console.warn('ENCRYPTION_KEY is not set. Using a published key, for development only.');
    }
    // The raw variable, not the trimmed one, so existing ciphertext still opens.
    const encryptionKey = configured
      ? (process.env.ENCRYPTION_KEY as string)
      : PUBLISHED_ENCRYPTION_KEYS[0];
    this.secretKey = this.deriveKey(encryptionKey);
    this.publishedKeys = PUBLISHED_ENCRYPTION_KEYS.filter((k) => k !== encryptionKey).map((k) =>
      this.deriveKey(k),
    );
  }

  private deriveKey(secret: string): Buffer {
    return crypto.scryptSync(secret, 'salt', 32);
  }

  encrypt(text: string): string {
    if (!text) return text;

    try {
      // Use 12-byte IV for GCM mode (recommended)
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv(this.algorithm, this.secretKey, iv);

      let encrypted = cipher.update(text, 'utf8', 'hex');
      encrypted += cipher.final('hex');

      const authTag = cipher.getAuthTag();

      return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
    } catch (error) {
      console.error(error);
      throw new Error(`Encryption failed: ${error.message}`);
    }
  }

  decrypt(encryptedText: string): string {
    if (!encryptedText) return encryptedText;

    try {
      const parts = encryptedText.split(':');
      if (parts.length !== 3) {
        return encryptedText;
      }

      const [ivHex, authTagHex, encrypted] = parts;
      const iv = Buffer.from(ivHex, 'hex');
      const authTag = Buffer.from(authTagHex, 'hex');

      // GCM authenticates, so a wrong key fails instead of returning rubbish.
      try {
        return this.open(this.secretKey, iv, authTag, encrypted);
      } catch (error) {
        for (const key of this.publishedKeys) {
          try {
            return this.open(key, iv, authTag, encrypted);
          } catch {
            // Not written with this one either.
          }
        }
        throw error;
      }
    } catch (error) {
      console.error('Decryption failed:', error);
      // Return the original text if decryption fails (fallback for non-encrypted or corrupted data)
      return encryptedText;
    }
  }

  private open(key: Buffer, iv: Buffer, authTag: Buffer, encrypted: string): string {
    const decipher = crypto.createDecipheriv(this.algorithm, key, iv);
    decipher.setAuthTag(authTag);
    return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
  }

  encryptJson(obj: any): string | null {
    if (!obj) return null;
    return this.encrypt(JSON.stringify(obj));
  }

  decryptJson<T = any>(encryptedText: string): T | null {
    if (!encryptedText) return null;
    const decrypted = this.decrypt(encryptedText);
    return JSON.parse(decrypted) as T;
  }

  generateRandomString(length: number = 32): string {
    return crypto.randomBytes(length).toString('hex');
  }

  hash(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex');
  }
}
