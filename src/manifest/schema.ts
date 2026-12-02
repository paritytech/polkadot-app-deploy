/**
 * Handwritten validators for product-manifest shapes.
 *
 * Domain validation is shape-only. It mirrors dotNS label rules without
 * importing the chain-aware [`parseDomainName`](../dotns.ts) helper, so the
 * module stays free of the polkadot-api dep. Authoritative ownership and
 * eligibility checks happen at publish-time preflight in
 * [`publish.ts`](./publish.ts).
 *
 * Subname depth is not checked here (bulletin-deploy #1449, folded into
 * #1443): `parseDomainName` accepts any depth, so this validator has
 * nothing to mirror — it never had an opinion on depth beyond ordinary
 * domain shape. DOMAIN_RE's `(\.LABEL)*` already accepts arbitrary depth.
 */

import type {
  AppVersion,
  ExecutableManifest,
  FundingMode,
  Granted,
  IconFormat,
  ProductConfig,
  RootManifest,
} from "./types.js";

export interface ValidationOk<T> {
  ok: true;
  value: T;
  /** Non-blocking findings. Present only when there is at least one. */
  warnings?: string[];
}

export interface ValidationErr {
  ok: false;
  errors: string[];
  /** Non-blocking findings. Present only when there is at least one. */
  warnings?: string[];
}

export type ValidationResult<T> = ValidationOk<T> | ValidationErr;

/**
 * The `abiVersion` the currently released host accepts, for all four ABI
 * fields (`runtime`, `graphics`, `deviceInput`, `audio`).
 *
 * Informational only. The ABI contracts are owned by polkavm-host-runtime
 * (ADR 0001, docs/adr/0001-application-runtime-abi-version.md), not by this
 * repo. We only enforce that each value is a positive integer (the manifest
 * shape); a different positive integer produces a warning, never an error, so
 * a host ABI bump needs no polkadot-app-deploy release. A stale value here only
 * yields a stale warning.
 */
export const KNOWN_HOST_ABI_VERSION = 1;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Shape-check an `abiVersion` (error) and flag unknown-to-us values (warning). */
function checkAbiVersion(
  value: unknown,
  field: string,
  errors: string[],
  warnings: string[],
  note = "",
): void {
  if (!isPositiveInteger(value)) {
    errors.push(`${field} must be a positive integer (got ${JSON.stringify(value)})`);
  } else if (value !== KNOWN_HOST_ABI_VERSION) {
    warnings.push(
      `${field} is ${value}, but the released host accepts ${KNOWN_HOST_ABI_VERSION}; the host may refuse it at launch${note}`,
    );
  }
}

const ICON_FORMATS: readonly IconFormat[] = ["jpeg", "png"];
const KIND_APP = "app";
const KIND_WIDGET = "widget";
const KIND_FUNDING = "funding";
const KIND_WORKER = "worker";
const EXECUTABLE_KINDS = [KIND_APP, KIND_WIDGET, KIND_FUNDING, KIND_WORKER] as const satisfies readonly ExecutableManifest["kind"][];
// Strict on the publishing side: Hosts ignore unrecognised modes, publishers MUST NOT emit them.
const FUNDING_MODES: readonly FundingMode[] = ["CARD", "BANK", "CRYPTO"];
// Same asymmetry as FUNDING_MODES, but it cuts only one way — see the
// `strict` parameter on validateTrustedProducts below. The publish side
// rejects an unrecognised grant (RFC line 338: publishers MUST NOT emit
// them), because a typo there would silently grant nothing. The read side
// MUST NOT reject it (RFC lines 464, 492): a Host ignores the value and
// keeps the recognised ones, so a manifest carrying a grant from a newer
// RFC version still has to validate here.
const GRANTED_VALUES: readonly Granted[] = ["all", "storage", "context"];

/** dotNS label rule: 1 to 63 chars of `[a-z0-9-]`, no leading or trailing hyphen. */
const LABEL = String.raw`(?!-)[a-z0-9-]{1,63}(?<!-)`;
// The TLD is a per-network on-chain value (DotnsProtocolRegistry.tld()), so
// enumerating known TLDs here means every new network needs a code change
// plus a release before its product configs validate — exactly the failure
// mode a network's TLD changing underneath it would trigger. This
// validator's job is shape, not membership: whether a given domain is the
// RIGHT TLD for the target environment is a chain-aware question, answered
// in src/manifest/publish.ts — the layer that has the environment's resolved
// TLD in hand (see domainMatchesEnvTld there). It rejects a domain that does
// not end in that TLD before any chain call, which is what keeps a typo from
// becoming an opaque not-the-owner revert.
const TLD_FRAGMENT = "[a-z]{2,63}";
const DOMAIN_RE = new RegExp(`^${LABEL}(\\.${LABEL})*\\.${TLD_FRAGMENT}$`, "i");
// A trustedProducts key is a single dotNS label with no TLD suffix (the Host
// appends the network's TLD itself) — reuses the same per-label shape as
// LABEL above, anchored to the whole key.
const PRODUCT_LABEL_RE = new RegExp(`^${LABEL}$`);

// #1487: the top-level `ProductConfig` shape, per src/manifest/types.ts.
// Unlike an unrecognised icon.format or trustedProducts grant value — which
// the RFC requires a *reader* (validateRootManifest) to tolerate for
// forward-compat (RFC lines 464, 492-494) — there is no such requirement for
// an unrecognised top-level key on the *author-facing* config. Keeping this
// permissive let a typo'd or unsupported key (e.g. #1484's `trustedProducts`
// mistake) deploy green while the field was silently dropped. Deliberately
// scoped to validateProductConfig only: validateRootManifest stays as
// tolerant of unknown top-level manifest fields as it already is.
const PRODUCT_CONFIG_TOP_LEVEL_FIELDS = [
  "domain",
  "displayName",
  "description",
  "icon",
  "executables",
  "trustedProducts",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Validate `trustedProducts`, shared by `validateRootManifest` (on-chain
 * read shape) and `validateProductConfig` (author-facing publish shape).
 *
 * The RFC does NOT define the same rules both places: `strict` picks between
 * them.
 *
 * - `strict: true` (product config / publish side, RFC line 338) — a
 *   TLD-suffixed key and an unrecognised grant value are both publisher
 *   mistakes and MUST fail validation, same as today.
 * - `strict: false` (root manifest / read side, RFC lines 464, 492-494) —
 *   models "would a Host accept this manifest". A TLD-suffixed key resolves
 *   to a name that does not exist, so the entry is inert, not invalid
 *   (line 494); an unrecognised grant value is ignored, with recognised
 *   values in the same entry still applying (line 492). Neither may fail
 *   validation on this side.
 *
 * Structural shape — `trustedProducts` must be an object, each value must be
 * an array — stays strict on both sides; those are shape errors, not the
 * documented-inert cases. An empty key and a non-lowercase key are likewise
 * unchanged by `strict`: the RFC exempts only the TLD-suffix and
 * unrecognised-grant cases above.
 *
 * `label` is `"root manifest"` or `"product config"`, matching this file's
 * existing hardcoded-prefix message style.
 */
function validateTrustedProducts(
  value: unknown,
  label: string,
  strict: boolean,
): string[] {
  if (!isPlainObject(value))
    return [`${label} trustedProducts must be an object`];
  const errors: string[] = [];
  for (const [key, grants] of Object.entries(value)) {
    if (key.length === 0) {
      errors.push(`${label} trustedProducts key must not be empty`);
    } else if (key.includes(".")) {
      // Read side (RFC 494): a TLD-suffixed key resolves to a name that does
      // not exist — the entry is inert, not a validation error, so no error
      // is pushed here when !strict.
      if (strict) {
        errors.push(
          `${label} trustedProducts key '${key}' must not include a TLD suffix (the host appends its own TLD) — use '${key.split(".")[0]}' instead of '${key}'`,
        );
      }
    } else if (key !== key.toLowerCase()) {
      errors.push(`${label} trustedProducts key '${key}' must be lowercase`);
    } else if (!PRODUCT_LABEL_RE.test(key)) {
      errors.push(
        `${label} trustedProducts key '${key}' must be a valid dotNS label`,
      );
    }
    if (!Array.isArray(grants)) {
      errors.push(`${label} trustedProducts['${key}'] must be an array`);
      continue;
    }
    // Read side (RFC 464, 492): an unrecognised grant value is ignored, not
    // a validation error — recognised values in the same entry still apply.
    // Only the publish side rejects it up front.
    if (strict) {
      errors.push(
        ...rejectUnknownEntries(
          grants,
          GRANTED_VALUES,
          `${label} trustedProducts['${key}']`,
        ),
      );
    }
  }
  return errors;
}

/**
 * Validate `icon.format`, shared by `validateRootManifest` (read) and
 * `validateProductConfig` (publish).
 *
 * Shape (both sides, unconditional) — `format` must be a non-empty string,
 * same requirement as `icon.cid`/`icon.path` right next to it.
 *
 * Value (`strict` picks the side):
 * - `strict: false` (read side) — an unrecognised value is exempt: a Host
 *   that cannot decode it renders a placeholder and keeps the product
 *   launchable. This package has no icon-rendering surface of its own, so
 *   tolerating the value here is the entirety of the read-side obligation.
 * - `strict: true` (publish side) — publishers MUST NOT emit an
 *   unrecognised value, so it still fails validation.
 */
function validateIconFormat(format: unknown, label: string, strict: boolean): string[] {
  if (!isNonEmptyString(format)) {
    return [`${label} icon.format must be a non-empty string (got ${JSON.stringify(format)})`];
  }
  if (strict && !ICON_FORMATS.includes(format as IconFormat)) {
    return [
      `${label} icon.format must be one of ${ICON_FORMATS.join(", ")} (got ${JSON.stringify(format)})`,
    ];
  }
  return [];
}

function isAppVersion(value: unknown): value is AppVersion {
  if (!Array.isArray(value)) return false;
  if (value.length !== 3 && value.length !== 4) return false;
  if (!value.slice(0, 3).every(n => Number.isSafeInteger(n) && (n as number) >= 0)) {
    return false;
  }
  if (value.length === 4 && !isNonEmptyString(value[3])) return false;
  return true;
}

function rejectUnknownFields(
  input: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
): string[] {
  return Object.keys(input)
    .filter((key) => !allowed.includes(key))
    .map((key) => `${prefix}contains unknown field '${key}'`);
}

/**
 * Reject array entries outside a known value set, one message per offender.
 *
 * Shared by the two publish-side enum arrays — an executable's funding
 * `modes` and a `trustedProducts` grant list. Both are strict on the way out
 * for the same reason: a Host ignores a value it does not recognise, so an
 * unrecognised entry published here would silently do nothing.
 */
function rejectUnknownEntries<T extends string>(
  values: unknown[],
  allowed: readonly T[],
  describe: string,
): string[] {
  return values
    .filter((value) => !allowed.includes(value as T))
    .map(
      (value) =>
        `${describe} entries must be one of ${allowed.join(", ")} (got ${JSON.stringify(value)})`,
    );
}

/** A path inside an executable's archive: relative, '/'-separated, no empty, '.', or '..' segments. */
function isArchiveRelativePath(value: string): boolean {
  return (
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  );
}

function validateRelativeEntrypoint(
  value: unknown,
  suffix: string,
  prefix: string,
): string[] {
  if (!isNonEmptyString(value))
    return [`${prefix}entrypoint must be a non-empty string`];
  if (!isArchiveRelativePath(value)) {
    return [
      `${prefix}entrypoint must be a relative path with no empty, '.', or '..' segments`,
    ];
  }
  if (!value.toLowerCase().endsWith(suffix)) {
    return [`${prefix}entrypoint must end with ${suffix}`];
  }
  return [];
}

function validateRequiredFeatures(
  value: unknown,
  allowed: readonly string[],
  prefix: string,
): string[] {
  if (
    !Array.isArray(value) ||
    value.some((feature) => typeof feature !== "string") ||
    new Set(value).size !== value.length
  ) {
    return [`${prefix}requiredFeatures must be an array of unique strings`];
  }
  const unknown = value.filter((feature) => !allowed.includes(feature as string));
  return unknown.map(
    (feature) => `${prefix}requiredFeatures contains unsupported feature ${JSON.stringify(feature)}`,
  );
}

const GRAPHICS_PROFILES = ["framebuffer", "tri2d", "webgpu-raster"] as const;
const DEVICE_INPUT_FEATURES = [
  "pointer",
  "keyboard",
  "touch",
  "wheel",
  "text",
  "ime",
  "focus",
] as const;
const GPU_LIMIT_CEILINGS: Readonly<Record<string, number>> = {
  maxTextureDimension2D: 4096,
  maxBufferSize: 16 * 1024 * 1024,
  maxBindingsPerBindGroup: 16,
  maxBindGroups: 4,
  maxVertexBuffers: 8,
  maxVertexAttributes: 16,
  maxColorAttachments: 4,
  maxStorageBufferBindingSize: 16 * 1024 * 1024,
  maxStorageBuffersPerShaderStage: 8,
};

function validateGraphicsRequirement(value: unknown, prefix: string, warnings: string[]): string[] {
  if (!isPlainObject(value)) return [`${prefix}graphics must be an object`];
  const errors = rejectUnknownFields(
    value,
    ["abiVersion", "profile", "requiredFeatures", "requiredLimits"],
    `${prefix}graphics `,
  );
  checkAbiVersion(value.abiVersion, `${prefix}graphics.abiVersion`, errors, warnings);
  if (!GRAPHICS_PROFILES.includes(value.profile as (typeof GRAPHICS_PROFILES)[number])) {
    errors.push(`${prefix}graphics.profile must be one of ${GRAPHICS_PROFILES.join(", ")}`);
  }
  errors.push(...validateRequiredFeatures(value.requiredFeatures, [], `${prefix}graphics.`));
  if (value.requiredLimits !== undefined) {
    if (value.profile !== "webgpu-raster" || !isPlainObject(value.requiredLimits)) {
      errors.push(
        `${prefix}graphics.requiredLimits requires the webgpu-raster profile and an object value`,
      );
    } else {
      for (const [key, minimum] of Object.entries(value.requiredLimits)) {
        const ceiling = GPU_LIMIT_CEILINGS[key];
        if (
          ceiling === undefined ||
          !Number.isSafeInteger(minimum) ||
          (minimum as number) <= 0 ||
          (minimum as number) > ceiling
        ) {
          errors.push(`${prefix}graphics.requiredLimits.${key} is unsupported or outside its profile ceiling`);
        }
      }
    }
  }
  return errors;
}

function validateOptionalCapability(
  value: unknown,
  allowedFeatures: readonly string[],
  prefix: string,
  warnings: string[],
): string[] {
  if (!isPlainObject(value)) return [`${prefix}must be an object`];
  const errors = rejectUnknownFields(value, ["abiVersion", "requiredFeatures"], prefix);
  checkAbiVersion(value.abiVersion, `${prefix}abiVersion`, errors, warnings);
  errors.push(...validateRequiredFeatures(value.requiredFeatures, allowedFeatures, prefix));
  return errors;
}

function validateAppV2(input: Record<string, unknown>, prefix: string, warnings: string[]): string[] {
  const runtime = input.runtime;
  if (!isPlainObject(runtime)) return [`${prefix}runtime must be an object`];

  const commonErrors = isAppVersion(input.appVersion)
    ? []
    : [`${prefix}appVersion must be [major, minor, patch] or [major, minor, patch, build]`];

  if (runtime.kind === "web") {
    return [
      ...commonErrors,
      ...rejectUnknownFields(input, ["$v", "kind", "appVersion", "runtime"], prefix),
      ...rejectUnknownFields(runtime, ["kind", "entrypoint"], `${prefix}runtime `),
      ...validateRelativeEntrypoint(runtime.entrypoint, ".html", `${prefix}runtime.`),
    ];
  }

  if (runtime.kind !== "polkavm") {
    return [...commonErrors, `${prefix}runtime.kind must be web or polkavm`];
  }

  const errors = [
    ...commonErrors,
    ...rejectUnknownFields(input, ["$v", "kind", "appVersion", "runtime", "capabilities"], prefix),
    ...rejectUnknownFields(runtime, ["kind", "abiVersion", "entrypoint"], `${prefix}runtime `),
    ...validateRelativeEntrypoint(runtime.entrypoint, ".polkavm", `${prefix}runtime.`),
  ];
  // The host owns this contract (polkavm-host-runtime ADR 0001): we check the
  // shape only and warn, never block, on a value other than the known one.
  checkAbiVersion(
    runtime.abiVersion,
    `${prefix}runtime.abiVersion`,
    errors,
    warnings,
    " (see polkavm-host-runtime ADR 0001)",
  );
  if (!isPlainObject(input.capabilities)) {
    errors.push(`${prefix}capabilities must be an object`);
    return errors;
  }
  const capabilities = input.capabilities;
  errors.push(
    ...rejectUnknownFields(capabilities, ["graphics", "deviceInput", "audio"], `${prefix}capabilities `),
  );
  errors.push(...validateGraphicsRequirement(capabilities.graphics, `${prefix}capabilities.`, warnings));
  if (capabilities.deviceInput !== undefined) {
    errors.push(
      ...validateOptionalCapability(
        capabilities.deviceInput,
        DEVICE_INPUT_FEATURES,
        `${prefix}capabilities.deviceInput.`,
        warnings,
      ),
    );
  }
  if (capabilities.audio !== undefined) {
    errors.push(
      ...validateOptionalCapability(capabilities.audio, [], `${prefix}capabilities.audio.`, warnings),
    );
  }
  return errors;
}

function validateWidgetFields(input: Record<string, unknown>, p: string): string[] {
  const errors: string[] = [];
  if ("description" in input && input.description !== undefined && typeof input.description !== "string") {
    errors.push(`${p}description must be a string when present`);
  }
  if (!isPlainObject(input.dimensions)) {
    errors.push(`${p}dimensions must be an object`);
    return errors;
  }
  const dims = input.dimensions;
  if (!Array.isArray(dims.height) || dims.height.length === 0 ||
      !dims.height.every(h => typeof h === "number" && Number.isInteger(h) && h >= 0)) {
    errors.push(`${p}dimensions.height must be a non-empty array of non-negative integers`);
  }
  if ("width" in dims && dims.width !== undefined &&
      !(typeof dims.width === "number" && Number.isInteger(dims.width) && dims.width > 0)) {
    errors.push(`${p}dimensions.width must be a positive integer when present`);
  }
  return errors;
}

function validateFundingFields(input: Record<string, unknown>, p: string): string[] {
  if (!Array.isArray(input.modes) || input.modes.length === 0) {
    return [`${p}modes must be a non-empty array`];
  }
  return rejectUnknownEntries(input.modes, FUNDING_MODES, `${p}modes`);
}

/** Largest card id or title a host accepts, in UTF-8 bytes after trimming and NFC (truapi `CHAT_FIELD_MAX_BYTES`). */
const POCKET_CARD_TEXT_MAX_BYTES = 256;

/**
 * Characters a host refuses in a card title, copied from the truapi core's
 * `validate_chat_name` → `normalize_chat_text` → `is_display_unsafe`
 * (rust/crates/truapi/src/platform.rs in paritytech/trinity-user-agents at
 * a12214e1, lines 509-526 and 851-864): controls, zero-width space, bidi
 * marks and overrides, line and paragraph separators, BOM and tag characters.
 * A name keeps joiners (ZWJ builds emoji, ZWNJ is needed by Persian).
 */
const DISPLAY_UNSAFE_CLASS =
  String.raw`\p{Cc}\u200B\u061C\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}`;
const POCKET_CARD_TITLE_UNSAFE = new RegExp(`[${DISPLAY_UNSAFE_CLASS}]`, "u");

/**
 * Characters a host refuses in a card id: the display-unsafe set plus the
 * invisible characters a name legitimately needs, from `normalize_chat_identifier`
 * → `is_identifier_unsafe` (same file, lines 497-506 and 821-830): soft
 * hyphen, joiners, invisible operators, variation selectors, and whitespace
 * other than a plain space. Hosts drop every card of a product when one id
 * fails this.
 */
const POCKET_CARD_ID_UNSAFE = new RegExp(
  `[${DISPLAY_UNSAFE_CLASS}\\u00AD\\u200C\\u200D\\u2060-\\u2064\\uFE00-\\uFE0F]|[^\\S ]`,
  "u",
);

const POCKET_CARD_FIELDS = ["id", "title", "preview", "faceShown"] as const;

const UTF8 = new TextEncoder();

/** Rust's `str::trim` strips Unicode White_Space; JS `trim` also strips U+FEFF, which a host screens out instead. */
const WHITE_SPACE_EDGES = /^\p{White_Space}+|\p{White_Space}+$/gu;

/** Why a host would refuse this card id, or undefined when it accepts it. */
function pocketCardIdError(id: unknown): string | undefined {
  if (!isNonEmptyString(id)) return "must be a non-empty string";
  // A host trims and NFC-normalizes the id; publishing it already so keeps the
  // add link and the record naming the same card.
  if (id !== id.trim().normalize("NFC")) return `must be trimmed and NFC-normalized (got ${JSON.stringify(id)})`;
  if (UTF8.encode(id).length > POCKET_CARD_TEXT_MAX_BYTES) return `must be at most ${POCKET_CARD_TEXT_MAX_BYTES} bytes`;
  if (POCKET_CARD_ID_UNSAFE.test(id)) {
    return "contains a character hosts refuse (invisible, control, or whitespace other than a space)";
  }
  return undefined;
}

/**
 * Why a host would refuse this card title, or undefined when it accepts it.
 * Unlike an id, a title is trimmed and normalized by the host rather than
 * refused for being untrimmed, so only what survives that is screened.
 */
function pocketCardTitleError(title: unknown): string | undefined {
  if (typeof title !== "string" || title === "") return "must be a non-empty string";
  const normalized = title.replace(WHITE_SPACE_EDGES, "").normalize("NFC");
  if (normalized === "") return "must not be blank after trimming";
  if (UTF8.encode(normalized).length > POCKET_CARD_TEXT_MAX_BYTES) {
    return `must be at most ${POCKET_CARD_TEXT_MAX_BYTES} bytes after trimming and NFC`;
  }
  if (POCKET_CARD_TITLE_UNSAFE.test(normalized)) {
    return "contains a character hosts refuse (control, bidi override, or other display-unsafe character)";
  }
  return undefined;
}

/** A pocket value hosts read as "no cards": null, or a card list that is empty. */
function isNoPocketCards(value: unknown): boolean {
  return value === null || (isPlainObject(value) && Array.isArray(value.cards) && value.cards.length === 0);
}

/**
 * Validate a worker's Pocket card list (Pocket modality RFC). Hosts drop all
 * of a product's cards when one definition is invalid, with only a log line,
 * so the shape is checked on both sides. Unknown fields are refused only when
 * `strict` (the author's config), as for icon formats and grants: a reader of
 * a published record tolerates fields a newer publisher added.
 */
function validatePocket(value: unknown, p: string, strict: boolean): string[] {
  if (!isPlainObject(value)) return [`${p}pocket must be an object with a cards array`];
  const errors = strict ? rejectUnknownFields(value, ["cards"], `${p}pocket `) : [];
  if (!Array.isArray(value.cards) || value.cards.length === 0) {
    return [...errors, `${p}pocket.cards must be a non-empty array`];
  }
  const seen = new Set<string>();
  value.cards.forEach((card, i) => {
    const at = `${p}pocket.cards[${i}]`;
    if (!isPlainObject(card)) {
      errors.push(`${at} must be an object`);
      return;
    }
    if (strict) errors.push(...rejectUnknownFields(card, POCKET_CARD_FIELDS, `${at} `));
    const idError = pocketCardIdError(card.id);
    if (idError) errors.push(`${at}.id ${idError}`);
    else if (seen.has(card.id as string)) errors.push(`${at}.id ${JSON.stringify(card.id)} repeats an earlier card`);
    else seen.add(card.id as string);
    const titleError = pocketCardTitleError(card.title);
    if (titleError) errors.push(`${at}.title ${titleError}`);
    // A path inside the worker archive, never a URL: hosts refuse a card that names one.
    if (!isNonEmptyString(card.preview)) {
      errors.push(`${at}.preview must be a non-empty string`);
    } else if (!isArchiveRelativePath(card.preview)) {
      errors.push(`${at}.preview must be a relative path inside the worker archive, with no empty, '.', or '..' segments`);
    }
    // Android reads a null faceShown as absent; the author's config does not.
    if (card.faceShown !== undefined && !(card.faceShown === null && !strict) && typeof card.faceShown !== "boolean") {
      errors.push(`${at}.faceShown must be a boolean when present`);
    }
  });
  return errors;
}

function validateWorkerFields(
  input: Record<string, unknown>,
  p: string,
  strict: boolean,
): string[] {
  const errors: string[] = [];
  if (!isNonEmptyString(input.entrypoint)) {
    errors.push(`${p}entrypoint must be a non-empty string`);
  } else if (strict && !isArchiveRelativePath(input.entrypoint)) {
    errors.push(`${p}entrypoint must be a relative path with no empty, '.', or '..' segments`);
  } else if (
    !strict &&
    (input.entrypoint.startsWith("/") || input.entrypoint.split("/").includes(".."))
  ) {
    // Read path: keep the pre-#1714 rule. Hosts still accept forms like
    // "./index.js", and a record already on chain must not turn invalid on read.
    errors.push(`${p}entrypoint must be a relative path with no '..' segments`);
  }
  if (!isPlainObject(input.includes)) {
    errors.push(`${p}includes must be an object`);
    return errors;
  }
  const inc = input.includes;
  if (typeof inc.chat !== "boolean") errors.push(`${p}includes.chat must be a boolean`);
  if (typeof inc.pocket !== "boolean") errors.push(`${p}includes.pocket must be a boolean`);
  // Absent is legal and means false; present-but-not-a-boolean is not, because
  // a ceiling that cannot be read reliably must not resolve at all.
  if (inc.funding !== undefined && typeof inc.funding !== "boolean") {
    errors.push(`${p}includes.funding must be a boolean when present`);
  }
  if (inc.chat === false && inc.pocket === false && inc.funding !== true) {
    errors.push(`${p}includes must have at least one of chat / pocket / funding = true`);
  }
  // Hosts read a null pocket, or one with no cards, as "no cards"; only the
  // author's config insists on a real list.
  if (input.pocket !== undefined && !(!strict && isNoPocketCards(input.pocket))) {
    // #1708: hosts read a card list only when the worker declares the Pocket ceiling.
    if (inc.pocket !== true) errors.push(`${p}pocket requires includes.pocket = true`);
    errors.push(...validatePocket(input.pocket, p, strict));
  }
  return errors;
}

/** Validate a `RootManifest` JSON value read from a dotNS `manifest` text record. */
export function validateRootManifest(input: unknown): ValidationResult<RootManifest> {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["root manifest must be an object"] };
  }
  if (input.$v !== 1) errors.push(`root manifest $v must be 1 (got ${JSON.stringify(input.$v)})`);
  if (!isNonEmptyString(input.displayName)) errors.push("root manifest displayName must be a non-empty string");
  if (typeof input.description !== "string") errors.push("root manifest description must be a string");
  if (!isPlainObject(input.icon)) {
    errors.push("root manifest icon must be an object");
  } else {
    if (!isNonEmptyString(input.icon.cid)) errors.push("root manifest icon.cid must be a non-empty string");
    errors.push(...validateIconFormat(input.icon.format, "root manifest", /* strict */ false));
  }
  if (input.trustedProducts !== undefined) {
    errors.push(
      ...validateTrustedProducts(
        input.trustedProducts,
        "root manifest",
        /* strict */ false,
      ),
    );
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as RootManifest } : { ok: false, errors };
}

/** Validate an `ExecutableManifest` JSON value (one of `app | widget | funding | worker`). */
export function validateExecutableManifest(input: unknown): ValidationResult<ExecutableManifest> {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["executable manifest must be an object"] };
  }
  const kind = input.kind;
  const p = "executable manifest ";
  if (kind === KIND_APP && input.$v === 2) {
    errors.push(...validateAppV2(input, p, warnings));
  } else {
    if (input.$v !== 1) errors.push(`executable manifest $v must be 1 (got ${JSON.stringify(input.$v)})`);
    if (!isAppVersion(input.appVersion)) {
      errors.push("executable manifest appVersion must be [major, minor, patch] or [major, minor, patch, build]");
    }
    if (kind === KIND_APP) {
      errors.push(...rejectUnknownFields(input, ["$v", "kind", "appVersion"], p));
    } else if (kind === KIND_WIDGET) {
      errors.push(...validateWidgetFields(input, p));
    } else if (kind === KIND_FUNDING) {
      errors.push(...validateFundingFields(input, p));
    } else if (kind === KIND_WORKER) {
      errors.push(...validateWorkerFields(input, p, false));
    } else {
      errors.push(`${p}kind must be one of ${EXECUTABLE_KINDS.join(", ")} (got ${JSON.stringify(kind)})`);
    }
  }
  return errors.length === 0
    ? {
        ok: true,
        value: input as unknown as ExecutableManifest,
        ...(warnings.length > 0 && { warnings }),
      }
    : { ok: false, errors, ...(warnings.length > 0 && { warnings }) };
}

/** Validate a `polkadot-app-deploy.config.ts` default export. */
export function validateProductConfig(input: unknown): ValidationResult<ProductConfig> {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["product config must be an object (did you forget `export default`?)"] };
  }
  errors.push(
    ...rejectUnknownFields(input, PRODUCT_CONFIG_TOP_LEVEL_FIELDS, "product config "),
  );
  if (!isNonEmptyString(input.domain) || !DOMAIN_RE.test(input.domain)) {
    errors.push(
      "product config domain must be a non-empty dotNS name ending in a TLD of 2 or more letters (e.g. 'myapp.dot')",
    );
  }
  if (!isNonEmptyString(input.displayName)) errors.push("product config displayName must be a non-empty string");
  if (typeof input.description !== "string") errors.push("product config description must be a string");
  if (!isPlainObject(input.icon)) {
    errors.push("product config icon must be an object");
  } else {
    if (!isNonEmptyString(input.icon.path)) errors.push("product config icon.path must be a non-empty string");
    errors.push(...validateIconFormat(input.icon.format, "product config", /* strict */ true));
  }
  if (input.trustedProducts !== undefined) {
    errors.push(
      ...validateTrustedProducts(
        input.trustedProducts,
        "product config",
        /* strict */ true,
      ),
    );
  }
  if (!Array.isArray(input.executables) || input.executables.length === 0) {
    errors.push("product config executables must be a non-empty array");
  } else {
    const seenKinds = new Set<string>();
    input.executables.forEach((exec, index) => {
      errors.push(...validateExecutableConfig(exec, index, warnings));
      if (isPlainObject(exec) && typeof exec.kind === "string") {
        if (seenKinds.has(exec.kind)) errors.push(`executables[${index}]: duplicate kind '${exec.kind}'`);
        seenKinds.add(exec.kind);
      }
    });
  }
  return errors.length === 0
    ? {
        ok: true,
        value: input as unknown as ProductConfig,
        ...(warnings.length > 0 && { warnings }),
      }
    : { ok: false, errors, ...(warnings.length > 0 && { warnings }) };
}

function validateExecutableConfig(input: unknown, index: number, warnings: string[]): string[] {
  const p = `executables[${index}].`;
  if (!isPlainObject(input)) return [`executables[${index}] must be an object`];
  const errors: string[] = [];
  if (!isNonEmptyString(input.path)) errors.push(`${p}path must be a non-empty string`);
  const kind = input.kind;
  if (kind === KIND_APP) {
    const hasAppVersion = input.appVersion !== undefined;
    const hasManifest = input.manifest !== undefined;
    if (hasAppVersion === hasManifest) {
      errors.push(`${p}must declare exactly one of appVersion (App v1) or manifest (App v2)`);
    } else if (hasAppVersion && !isAppVersion(input.appVersion)) {
      errors.push(`${p}appVersion must be [major, minor, patch] or [major, minor, patch, build]`);
    } else if (hasManifest) {
      const result = validateExecutableManifest(input.manifest);
      warnings.push(...(result.warnings ?? []).map((w) => `${p}manifest: ${w}`));
      if (!result.ok) {
        errors.push(...result.errors.map((error) => `${p}manifest: ${error}`));
      } else if (result.value.kind !== KIND_APP || result.value.$v !== 2) {
        errors.push(`${p}manifest must be an App manifest with $v 2`);
      }
    }
  } else {
    if (!isAppVersion(input.appVersion)) {
      errors.push(`${p}appVersion must be [major, minor, patch] or [major, minor, patch, build]`);
    }
    if (kind === KIND_WIDGET) {
      errors.push(...validateWidgetFields(input, p));
    } else if (kind === KIND_FUNDING) {
      errors.push(...validateFundingFields(input, p));
    } else if (kind === KIND_WORKER) {
      errors.push(...validateWorkerFields(input, p, true));
    } else {
      errors.push(`${p}kind must be one of ${EXECUTABLE_KINDS.join(", ")} (got ${JSON.stringify(kind)})`);
    }
  }
  return errors;
}
