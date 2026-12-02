// Capture the signed-extension bytes papi computes for a tx, without signing it.

import { withCommonExtensions, withNonce } from "@polkadot-api/signers-common";
import { Enum } from "polkadot-api";
import {
  extensionValuesFromPayload,
  hexToBytes,
  type ExtensionValues,
} from "./encoding.js";

export interface CapturedExtensions {
  callData: Uint8Array;
  extensions: ExtensionValues;
}

/** The proof-carrying extension claim_pgas needs on Asset Hub (#1742). */
export const AS_PGAS_IDENTIFIER = "AsPgas";

/**
 * Neutral values for pipeline extensions papi cannot encode without one
 * (VerifyMultiSignature) or that only exist to be switched off. The capture
 * passes them as customSignedExtensions, so indexExtensions stays strict.
 */
export const NEUTRAL_EXTENSION_VALUES: Record<string, unknown> = {
  VerifyMultiSignature: Enum("Disabled"),
  RestrictOrigins: false,
};

export const NEUTRAL_CUSTOM_EXTENSIONS = Object.fromEntries(
  Object.entries(NEUTRAL_EXTENSION_VALUES).map(([id, value]) => [id, { value }]),
);

interface CapturableTx {
  create: (creator: unknown, options: never) => Promise<Uint8Array>;
}

/**
 * Run papi's enhancer chain over `tx` and abort before it signs, keeping the
 * bytes the enhancers produced. Nothing is submitted, and CheckNonce does not
 * apply to the General extrinsics this captures, so the nonce is pinned to 0:
 * withNonce would otherwise wait for finalization and make a runtime call for
 * the all-zero dummy account on every pass. Returns null if papi never reached
 * the creator.
 *
 * `requiredIdentifier` names the proof-carrying extension the call needs
 * (AsPgas on Asset Hub, AsPerson on People); the captured order and version
 * byte come from the metadata pipeline that contains it.
 */
export const captureExtensions = async (
  tx: CapturableTx,
  options: Record<string, unknown>,
  requiredIdentifier: string,
): Promise<CapturedExtensions | null> => {
  let captured: CapturedExtensions | null = null;
  const sentinel = new Error("__extension_capture_sentinel__");
  const creator = withNonce(new Uint8Array(32))(
    withCommonExtensions(async (payload) => {
      captured = {
        callData: hexToBytes(payload.callData),
        extensions: await extensionValuesFromPayload(payload, requiredIdentifier),
      };
      throw sentinel;
    }),
  );
  try {
    await tx.create(creator, { nonce: 0, ...options } as never);
  } catch (err) {
    if (err !== sentinel) throw err;
  }
  return captured;
};
