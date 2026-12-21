import { sha256 as localSha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export type Sha256Provider = 'webcrypto' | 'local';

export interface CryptoCapabilities {
  isSecureContext: boolean;
  hasWebCrypto: boolean;
  sha256Provider: Sha256Provider;
}

export function detectCryptoCapabilities(): CryptoCapabilities {
  const isSecureContext = typeof window !== 'undefined' ? window.isSecureContext : true;
  const subtle = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto.subtle : undefined;
  const hasWebCrypto = typeof subtle?.digest === 'function';
  return {
    isSecureContext,
    hasWebCrypto,
    sha256Provider: hasWebCrypto ? 'webcrypto' : 'local',
  };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto.subtle : undefined;
  if (subtle && typeof subtle.digest === 'function') {
    const digest = await subtle.digest('SHA-256', bytes);
    return bytesToHex(new Uint8Array(digest));
  }
  return bytesToHex(localSha256(bytes));
}
