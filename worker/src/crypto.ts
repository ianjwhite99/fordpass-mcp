/** Random secrets, hashes and encryption at rest, all with WebCrypto. */

const utf8 = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

export const randomText = (bytes: number): string => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** SHA-256 as base64url. Fast on purpose: it is only used on long random secrets, never on passwords. */
export async function sha256(text: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
}

/** Compares hashes, so the time taken says nothing about the secrets. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  return (await sha256(a)) === (await sha256(b));
}

/**
 * AES-256-GCM under a key derived for one user and one purpose. A sealed value moved to another user
 * or purpose does not open.
 */
export class Vault {
  constructor(private readonly key: string, private readonly userId: string) {}

  /** Whether `key` is 32 bytes in base64, as `openssl rand -base64 32` prints. */
  static isKey(key: string | undefined): boolean {
    try {
      return key !== undefined && fromBase64(key.trim()).length === 32;
    } catch {
      return false;
    }
  }

  private async derive(purpose: string): Promise<CryptoKey> {
    const master = await crypto.subtle.importKey("raw", fromBase64(this.key.trim()), "HKDF", false, ["deriveKey"]);
    const info = utf8.encode(`fordpass-mcp/v1/${purpose}/${this.userId}`);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
      master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
    );
  }

  async seal(purpose: string, value: unknown): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.derive(purpose), utf8.encode(JSON.stringify(value)));
    return `v1.${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
  }

  /** Null when the value was changed, or sealed with another key. */
  async open<T>(purpose: string, sealed: string): Promise<T | null> {
    const [version, iv, data] = sealed.split(".");
    if (version !== "v1" || !iv || !data) return null;
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, await this.derive(purpose), fromBase64(data));
      return JSON.parse(new TextDecoder().decode(plain)) as T;
    } catch {
      return null;
    }
  }
}
