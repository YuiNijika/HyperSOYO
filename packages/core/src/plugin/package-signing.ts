import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import type { PluginMetadata } from '@hypersoyo/contracts';

export interface PackageSignature {
  readonly keyId: string;
  readonly algorithm: 'Ed25519';
  readonly signature: string;
}

export function generatePackageKeyPair(): { publicKey: string; privateKey: string } {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

export function canonicalPackageMessage(metadata: PluginMetadata, sha256: string): string {
  return `HYPERSOYO_PACKAGE_V1\n${metadata.name}\n${metadata.version}\n${sha256}`;
}

export function signPackage(
  metadata: PluginMetadata,
  sha256: string,
  privateKey: string,
  keyId = 'default',
): PackageSignature {
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalPackageMessage(metadata, sha256)),
    privateKey,
  ).toString('base64');
  return { keyId, algorithm: 'Ed25519', signature };
}

export function verifyPackageSignature(
  metadata: PluginMetadata,
  sha256: string,
  signature: string,
  publicKey: string,
): boolean {
  try {
    return cryptoVerify(
      null,
      Buffer.from(canonicalPackageMessage(metadata, sha256)),
      publicKey,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}
