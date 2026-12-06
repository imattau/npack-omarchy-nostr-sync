// Pair a new desktop by its npub instead of pasting an nsec.
//
// The new desktop shows its machine npub. The host adds it (`pair add <npub>`)
// and publishes the group identity wrapped with NIP-44 to that npub, signed by
// the host's machine key. The new desktop only accepts a wrap signed by the
// host npub it was told to expect, so a stranger on the relay cannot hand it a
// key. The secret never travels in clear text and nobody pastes it.

import { decodeNpub, encodeNpub, finalizeEvent, nip44ConversationKey, nip44Decrypt, nip44Encrypt, verifyEvent, getPublicKey } from "./nostr.mjs";

export const PAIR_KIND = 30078;
export const PAIR_PREFIX = "omarchy-pair:1:";
const HEX64 = /^[0-9a-f]{64}$/;

export function parseNpub(value) {
  try {
    return decodeNpub(value);
  } catch {
    return "";
  }
}

export const npubOf = (hex) => encodeNpub(hex);

/** The wrap the host publishes. `identity` is the group identity {nsec, label}. */
export function buildPairEvent({ hostNsec, devicePubkey, identity, hostDevice }) {
  if (!HEX64.test(devicePubkey) || !identity || !HEX64.test(identity.nsec)) throw new Error("bad pairing input");
  const payload = { v: 1, device: String(hostDevice || "").slice(0, 60), identity: { nsec: identity.nsec, label: String(identity.label || "Shared").slice(0, 60) } };
  const key = nip44ConversationKey(hostNsec, devicePubkey);
  return finalizeEvent({
    kind: PAIR_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["d", PAIR_PREFIX + devicePubkey], ["p", devicePubkey]],
    content: nip44Encrypt(JSON.stringify(payload), key),
  }, hostNsec);
}

/** Open a wrap meant for us. Returns the payload, or null when it is not a valid wrap from `hostPubkey`. */
export function openPairEvent({ event, myNsec, hostPubkey }) {
  try {
    if (!event || event.kind !== PAIR_KIND || !verifyEvent(event)) return null;
    if (event.pubkey !== hostPubkey) return null;
    const me = getPublicKey(myNsec);
    const d = (event.tags || []).find((t) => t[0] === "d")?.[1];
    if (d !== PAIR_PREFIX + me) return null;
    const payload = JSON.parse(nip44Decrypt(event.content, nip44ConversationKey(myNsec, hostPubkey)));
    if (!payload || payload.v !== 1 || !HEX64.test(payload.identity?.nsec || "")) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Whether the relay should let this key in (NIP-42 callback). */
export function isAuthorized(config, pubkey) {
  const pairing = config.pairing || {};
  if (pairing.devices && pairing.devices[pubkey]) return true;
  if (config.machine && pubkey === config.machine.pubkey) return true;
  if (pairing.enforce) return false;
  return (config.identities || []).some((identity) => identity.pubkey === pubkey);
}
