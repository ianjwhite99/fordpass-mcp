/** Random secrets, hashes and encryption at rest, all with WebCrypto. */

const utf8 = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Takes base64url too. Throws for anything else. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

export const randomText = (bytes: number): string => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** SHA-256 as base64url. Fast on purpose: it is only used on long random secrets, never on passwords. */
export async function sha256(text: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
}

/** Whether two secrets or hashes are equal. The time it takes tells nothing but their length. */
export function sameText(a: string, b: string): boolean {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  let difference = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) difference |= x[i]! ^ (y[i] ?? 0);
  return difference === 0;
}

/**
 * AES-256-GCM under a key derived for one owner and one purpose. A sealed value moved to another owner
 * or purpose does not open. The owner is a user's id, or a fixed name for what belongs to no user yet. `key` is any long random text: HKDF makes the real keys from it.
 */
export class Vault {
  constructor(private readonly key: string, private readonly owner: string) {}

  private async derive(purpose: string): Promise<CryptoKey> {
    const master = await crypto.subtle.importKey("raw", utf8.encode(this.key.trim()), "HKDF", false, ["deriveKey"]);
    const info = utf8.encode(`fordpass-mcp/v1/${purpose}/${this.owner}`);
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

/**
 * What is stored for someone who holds a secret that is not stored: a browser or an agent. Anyone can encrypt for
 * them with `publicKey`, and only their secret opens it, because it is what `privateKey` is sealed with.
 */
export interface Holder {
  publicKey: string;
  privateKey: string;
}

const X25519 = { name: "X25519" };

async function newKeyPair(): Promise<{ publicKey: string; privateKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  return { publicKey: base64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)), privateKey: pair.privateKey };
}

/** The key that a sender's one-time pair and a holder's pair have in common. Both public keys go into it, so it fits no others. */
async function sharedVault(mine: CryptoKey, theirs: string, sender: string, holder: string, owner: string): Promise<Vault> {
  const theirKey = await crypto.subtle.importKey("raw", fromBase64(theirs), X25519, false, []);
  // Cloudflare's types call this field `$public`, but its runtime takes the standard name.
  const bits = await crypto.subtle.deriveBits({ name: "X25519", public: theirKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, mine, 256);
  return new Vault(`${base64url(new Uint8Array(bits as ArrayBuffer))}.${sender}.${holder}`, owner);
}

export async function newHolder(secret: string, owner: string): Promise<Holder> {
  const { publicKey, privateKey } = await newKeyPair();
  const pkcs8 = base64url(new Uint8Array((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer));
  return { publicKey, privateKey: await new Vault(secret, owner).seal("holder", pkcs8) };
}

export async function sealFor(publicKey: string, owner: string, value: string): Promise<string> {
  const once = await newKeyPair();
  const vault = await sharedVault(once.privateKey, publicKey, once.publicKey, publicKey, owner);
  return `${once.publicKey}.${await vault.seal("for holder", value)}`;
}

/** Null when `secret` isn't the holder's, or the value was sealed for someone else or changed. */
export async function openAs(holder: Holder, secret: string, owner: string, sealed: string): Promise<string | null> {
  const pkcs8 = await new Vault(secret, owner).open<string>("holder", holder.privateKey);
  const at = sealed.indexOf(".");
  if (pkcs8 === null || at < 0) return null;
  const sender = sealed.slice(0, at);
  const mine = await crypto.subtle.importKey("pkcs8", fromBase64(pkcs8), X25519, false, ["deriveBits"]);
  return (await sharedVault(mine, sender, sender, holder.publicKey, owner)).open<string>("for holder", sealed.slice(at + 1));
}
