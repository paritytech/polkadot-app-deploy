import { NonRetryableError } from "../errors.js";
import { hexToBytes } from "./encoding.js";

const ENTROPY_PATTERN = /^(0x)?[0-9a-fA-F]{64}$/;

export function personRingVrfEntropyBytes(text: string): Uint8Array {
  const hex = text.trim();
  if (!ENTROPY_PATTERN.test(hex)) {
    throw new NonRetryableError("PERSON_RING_VRF_ENTROPY is not a 32-byte hex value (64 hex digits, optional 0x prefix).");
  }
  return hexToBytes(hex);
}
