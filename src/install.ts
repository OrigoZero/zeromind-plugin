import { generateKeyPairSync } from "node:crypto";
import { installSecret, loadCache, reviseCache, type SessionCache } from "./config.js";
import { registerInstall } from "./zeromind-client.js";

/** The machine's one install: reused when the cache holds one, registered otherwise. */
export const ensureRegistered = async (opts: { installName: string }): Promise<SessionCache> => {
  const existing = loadCache();
  if (existing?.install_id && installSecret(existing)) {
    return { ...existing, install_secret: installSecret(existing) };
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const { install_id, install_secret } = await registerInstall({
    install_name: opts.installName,
    public_key: pubPem,
  });
  // The registration is a network call made outside the lock; the file is read
  // again under it, so an install the engine or the proxy registered meanwhile
  // is kept and this one is left unused.
  const written = await reviseCache((current) => {
    if (current?.install_id && installSecret(current)) return undefined;
    return {
      ...(current ?? {}),
      install_id,
      install_secret,
      install_private_key: privPem,
      install_name: opts.installName,
      ...(current?.session_token ? {} : { session_token: install_secret }),
    };
  });
  return { ...written, install_secret: installSecret(written) };
};
