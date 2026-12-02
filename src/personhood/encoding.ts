// Encoding utilities for V5 General extrinsics and ring-VRF proofs.
// Ported from the citizenship monorepo (pb-encoding.ts). Self-contained:
// only deps are @noble/hashes, @polkadot-api/substrate-bindings, polkadot-api.

import { blake2b } from "@noble/hashes/blake2b";

export type ExtensionValues = {
  /** Pipeline-ordered identifiers from `metadata.extrinsic.signedExtensions`. */
  order: string[];
  /**
   * The extension-pipeline version this order belongs to. V16 metadata
   * publishes one list per version (`signedExtensionsByVersion`); the V5
   * General extrinsic's version byte must name the same pipeline the order
   * was read from, or the chain decodes the body against the wrong list.
   */
  version: number;
  /** Per-identifier explicit + implicit bytes as papi computed them. */
  byIdentifier: Record<
    string,
    { value: Uint8Array; additionalSigned: Uint8Array }
  >;
};

export const concatBytes = (...arrays: Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
};

/** SCALE compact-encode a non-negative integer (length-prefix use only). */
export const compactEncode = (n: number): Uint8Array => {
  if (n < 0) throw new Error("compactEncode: negative");
  if (n < 64) return new Uint8Array([n << 2]);
  if (n < 16384) {
    const v = (n << 2) | 0b01;
    return new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  }
  if (n < 1073741824) {
    const v = (n << 2) | 0b10;
    return new Uint8Array([
      v & 0xff,
      (v >> 8) & 0xff,
      (v >> 16) & 0xff,
      (v >>> 24) & 0xff,
    ]);
  }
  throw new Error("compactEncode: value too large for inline path");
};

export const blake2_256 = (data: Uint8Array): Uint8Array =>
  blake2b(data, { dkLen: 32 });

/**
 * Build the bytes the runtime hashes for `AsPersonalIdentityWithProof`.
 *
 * msg = blake2_256( encode((ext_version, &call), &rest_ext, &rest_ext.implicit()) )
 *
 * The leading byte is the extension-version byte that prefixes V5 General
 * transactions: the version of the extension pipeline the transaction uses.
 */
export const buildImplicationMessage = (
  callBytes: Uint8Array,
  extensions: ExtensionValues,
  excludeIdentifiers: string | Set<string>,
  extensionVersion = extensions.version,
): Uint8Array => {
  const exclude =
    typeof excludeIdentifiers === "string"
      ? new Set([excludeIdentifiers])
      : excludeIdentifiers;
  const restExplicit: Uint8Array[] = [];
  const restImplicit: Uint8Array[] = [];
  for (const id of extensions.order) {
    if (exclude.has(id)) continue;
    const ext = extensions.byIdentifier[id];
    if (!ext) throw new Error(`buildImplication: missing extension '${id}'`);
    restExplicit.push(ext.value);
    restImplicit.push(ext.additionalSigned);
  }
  const implication = concatBytes(
    new Uint8Array([extensionVersion]),
    callBytes,
    ...restExplicit,
    ...restImplicit,
  );
  return blake2_256(implication);
};

/**
 * Build the V5 General extrinsic wire bytes:
 *
 *   compactLen( 0x45 || ext_version || concat(all_explicit) || callBytes )
 *
 * `0x45` = version 5 + type General (`5 + (1 << 6)`).
 */
export const buildV5GeneralExtrinsic = (
  callBytes: Uint8Array,
  extensions: ExtensionValues,
  extensionVersion = extensions.version,
): Uint8Array => {
  const explicit = extensions.order.map((id) => {
    const ext = extensions.byIdentifier[id];
    if (!ext) throw new Error(`buildV5General: missing extension '${id}'`);
    return ext.value;
  });
  const body = concatBytes(
    new Uint8Array([0x45]),
    new Uint8Array([extensionVersion]),
    ...explicit,
    callBytes,
  );
  return concatBytes(compactEncode(body.length), body);
};

export const toHex = (bytes: Uint8Array): `0x${string}` => {
  let hex = "0x";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex as `0x${string}`;
};

/**
 * Convert a hex string (with or without 0x prefix) to Uint8Array. Buffer.from
 * stops at the first non-hex character and drops an odd trailing nibble, so
 * validate first: a silently shortened proof context reaches the chain as a bad
 * proof instead of failing here.
 */
export const hexToBytes = (hex: string): Uint8Array => {
  const body = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (body.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(body)) {
    throw new Error(`not a hex string: ${hex.length > 48 ? hex.slice(0, 48) + "..." : hex}`);
  }
  return new Uint8Array(Buffer.from(body, "hex"));
};

/** Convert Uint8Array to a lowercase 0x-prefixed hex string. */
export const bytesToHex = (b: Uint8Array): string =>
  "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export interface ExtensionPipeline {
  /** Extension-pipeline version byte this list belongs to. */
  version: number;
  /** Pipeline-ordered signed-extension identifiers. */
  order: string[];
}

/**
 * Parse the chain metadata (passed to `signer.signTx`) and return every
 * transaction-extension pipeline the runtime publishes, ordered by version.
 *
 * V14/V15 metadata carries a single flat list (reported as version 0); V16
 * carries `signedExtensionsByVersion`, one index list per pipeline version.
 */
export const readExtensionPipelines = async (
  metadata: Uint8Array,
): Promise<ExtensionPipeline[]> => {
  const { decAnyMetadata, unifyMetadata } = await import(
    "@polkadot-api/substrate-bindings"
  );
  const decoded = decAnyMetadata(metadata);
  const unified = unifyMetadata(decoded);
  const raw = unified.extrinsic.signedExtensions as unknown;
  // Normalize the three shapes `unifyMetadata` produces to
  // Record<version, entries>: V16 publishes one list per pipeline version
  // (as a Record, or as an array of lists indexed by version); V14/V15 carry
  // a single flat list, which the extrinsic version byte addresses as 0.
  let byVersion: Record<string, Array<{ identifier: string }>> | null = null;
  if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) {
    byVersion = Object.fromEntries(
      raw.map((entries, version) => [String(version), entries as Array<{ identifier: string }>]),
    );
  } else if (Array.isArray(raw)) {
    byVersion = { "0": raw as Array<{ identifier: string }> };
  } else if (raw !== null && typeof raw === "object") {
    const entries = Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, Array<{ identifier: string }>] => Array.isArray(entry[1]),
    );
    if (entries.length > 0) byVersion = Object.fromEntries(entries);
  }
  const pipelines: ExtensionPipeline[] = byVersion
    ? Object.entries(byVersion).map(([version, entries]) => ({
        version: Number(version),
        order: entries.map((entry) => entry.identifier),
      }))
    : [];
  pipelines.sort((left, right) => left.version - right.version);
  if (pipelines.length === 0 || pipelines.some((p) => p.order.length === 0)) {
    throw new Error("metadata has no signed extensions");
  }
  return pipelines;
};

/**
 * Pick the extension pipeline that contains `requiredIdentifier` and return
 * it with its version byte. Proof-carrying extensions (AsPgas on Asset Hub,
 * AsPerson on People) live only in the newer pipeline versions, so reading
 * version 0's list drops them from the assembled extrinsic. Throws when no
 * published pipeline contains the identifier — assembling against a list
 * that lacks it would silently drop the proof.
 */
export const pickExtensionPipeline = (
  pipelines: ExtensionPipeline[],
  requiredIdentifier: string,
): ExtensionPipeline => {
  const pipeline = pipelines.find((candidate) =>
    candidate.order.includes(requiredIdentifier),
  );
  if (!pipeline) {
    throw new Error(
      `no transaction-extension pipeline contains '${requiredIdentifier}' ` +
        `(versions: ${pipelines.map((p) => `${p.version}(${p.order.length})`).join(", ")})`,
    );
  }
  return pipeline;
};

/**
 * Parse the chain metadata and return the pipeline-ordered list of
 * signed-extension identifiers for the pipeline that contains
 * `requiredIdentifier`, together with that pipeline's version byte.
 */
export const readExtensionOrder = async (
  metadata: Uint8Array,
  requiredIdentifier: string,
): Promise<ExtensionPipeline> =>
  pickExtensionPipeline(
    await readExtensionPipelines(metadata),
    requiredIdentifier,
  );

/**
 * SCALE-encode `Vec<[u8; 32]>` — the shape that `verifiablejs.one_shot(...)`
 * decodes as the ring members list. Each input must be exactly 32 bytes.
 * Encoded as: compact(len) || member[0] || member[1] || ...
 */
export const encodeMembers = (members: Uint8Array[]): Uint8Array => {
  for (const m of members) {
    if (m.length !== 32) throw new Error("member key must be 32 bytes");
  }
  return concatBytes(compactEncode(members.length), ...members);
};

type PayloadExtension = { id: string; extra: string; additionalSigned: string };

/**
 * Index a papi v3 payload's extension array against the pipeline order. A
 * duplicate id keeps the first entry, which is what papi's own reader does
 * (raw-tx-creator's getExtensionData uses `find`), so the extrinsic body and the
 * signed payload stay in agreement.
 */
export const indexExtensions = (
  pipeline: ExtensionPipeline,
  extensions: PayloadExtension[],
): ExtensionValues => {
  const byIdentifier: ExtensionValues["byIdentifier"] = {};
  for (const ext of extensions) {
    if (ext.id in byIdentifier) continue;
    byIdentifier[ext.id] = {
      value: hexToBytes(ext.extra),
      additionalSigned: hexToBytes(ext.additionalSigned),
    };
  }
  const missing = pipeline.order.filter((id) => !(id in byIdentifier));
  if (missing.length > 0) {
    throw new Error(`papi did not produce signed extension(s): ${missing.join(", ")}`);
  }
  return { order: pipeline.order, version: pipeline.version, byIdentifier };
};

/**
 * Resolved extension bytes from a papi v3 `TxPayloadV1`. The payload's own array
 * order is undefined, so the pipeline order still comes from metadata — the
 * pipeline that contains `requiredIdentifier`, since that is the extension the
 * call needs and the one whose version byte the extrinsic must carry.
 */
let pipelineCache: { key: string; pipeline: ExtensionPipeline } | null = null;

export const extensionValuesFromPayload = async (
  payload: {
    context: { metadata: string };
    extensions: PayloadExtension[];
  },
  requiredIdentifier: string,
): Promise<ExtensionValues> => {
  // Decoding the runtime metadata is the expensive part and each flow captures
  // twice against the same chain, so keep the last decode.
  // Key on a digest, not the hex itself: the metadata runs to megabytes and the
  // cache would otherwise hold it for the life of the process.
  const key = `${requiredIdentifier}:${toHex(blake2b(new TextEncoder().encode(payload.context.metadata), { dkLen: 16 }))}`;
  if (pipelineCache?.key !== key) {
    pipelineCache = {
      key,
      pipeline: await readExtensionOrder(hexToBytes(payload.context.metadata), requiredIdentifier),
    };
  }
  return indexExtensions(pipelineCache.pipeline, payload.extensions);
};
