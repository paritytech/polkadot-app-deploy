// The `<marker><json>` line the E2E setup tools print so a caller can judge a
// step from state read back off the chain instead of an exit code.
//
// One definition of each marker, shared by producer and consumer. Node builtins
// only, so a consumer can import this without loading polkadot-api.

export const DEV_PERSON_VERIFICATION_MARKER = "SETUP_E2E_DEV_PERSON_VERIFICATION "; // tools/setup-e2e-dev-person.mjs

/** Builds the line a producer prints. */
export function formatSummaryLine(marker, payload) {
  return `${marker}${JSON.stringify(payload)}`;
}

/**
 * Finds and parses the tool's `<marker><json>` summary line (last one wins).
 * Returns { found:false }, { found:true, error } or { found:true, value }.
 */
export function parseSummaryLine(text, marker) {
  const lines = String(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith(marker));
  if (lines.length === 0) return { found: false };
  const raw = lines[lines.length - 1].slice(marker.length);
  try {
    return { found: true, value: JSON.parse(raw) };
  } catch (e) {
    return { found: true, error: `summary line is not valid JSON (${e.message})` };
  }
}
