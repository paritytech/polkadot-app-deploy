import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import {
  defineConfig,
  validateRootManifest,
  validateExecutableManifest,
  validateProductConfig,
  pessimisticSizePreflight,
  assertWithinBudget,
  getTextRecordBudgetBytes,
  DEFAULT_TEXT_RECORD_BUDGET_BYTES,
  PLACEHOLDER_CID,
  loadProductConfig,
  preflightProductConfig,
  checkProductConfigFilesExist,
  publishManifest,
  formatConfigLoadError,
} from "../dist/index.js";
import { registerOrEnsureResolver, domainMatchesEnvTld, manifestSignerOptions } from "../dist/manifest/publish.js";
import { composeExecutable, composeRoot, selfListedKeys } from "../dist/manifest/compose.js";
import { NonRetryableError } from "../dist/errors.js";
import { bulletinSelection, setBulletinEndpoints, __selectStorageProviderModeForTest, resolveProductSigner } from "../dist/deploy.js";
import { DEFAULT_STACK_ID, readShippedStack } from "../dist/stacks.js";
import { deriveProductSigner } from "../dist/product-account.js";

describe("validateRootManifest", () => {
  test("accepts a well-formed v1 root manifest", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "Short description.",
      icon: { cid: "bafy123", format: "png" },
    });
    assert.equal(result.ok, true);
  });

  test("rejects when $v is not 1", () => {
    const result = validateRootManifest({
      $v: 2,
      displayName: "DemoApp",
      description: "",
      icon: { cid: "bafy", format: "png" },
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("$v must be 1")));
  });

  // A Host reading this on-chain record must not fail validation over an
  // unrecognised icon.format — it renders a placeholder and keeps the
  // product launchable. This test used to assert the reverse (rejection);
  // that strictness still exists, just on the publish side — see
  // validateProductConfig's "still rejects an unrecognised icon.format" test
  // below, unaffected by this change.
  test("tolerates an unrecognised icon.format (read side must not fail)", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "",
      icon: { cid: "bafy", format: "webp" },
    });
    assert.equal(
      result.ok,
      true,
      `>> FAIL: validateRootManifest unrecognised-icon-format-tolerated: a Host must not fail validation over an unrecognised icon.format and must instead render a placeholder; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  // The exemption is for an unrecognised *value*, not a missing or
  // wrong-typed field. Shape stays strict on both sides, same as icon.cid
  // right next to it.
  test("rejects icon.format entirely absent — shape error, not an unrecognised value", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "",
      icon: { cid: "bafy" },
    });
    assert.equal(
      result.ok,
      false,
      `>> FAIL: validateRootManifest icon-format-absent-rejected: a missing icon.format is a shape error (same as a missing icon.cid), not the unrecognised-value exemption; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  test("rejects a non-string icon.format — shape error, not an unrecognised value", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "",
      icon: { cid: "bafy", format: 42 },
    });
    assert.equal(
      result.ok,
      false,
      `>> FAIL: validateRootManifest icon-format-non-string-rejected: icon.format must be a string before "is it a recognised one" is even the question; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  test("rejects when icon is missing entirely", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "",
    });
    assert.equal(result.ok, false);
  });

  // #1487 regression guard: the fix for #1487 only adds an unknown-top-level-field
  // check to validateProductConfig. These two cases are the RFC-protected
  // leniency validateRootManifest must keep even after that change — RFC
  // lines 464/492: "Two things are exempt and MUST NOT fail validation: an
  // unrecognised grant value in trustedProducts" (icon.format's own RFC-464
  // exemption is a separate, pre-existing gap — see PR description).
  test("tolerates an unrecognised trustedProducts grant value (RFC line 492 — read side must not fail)", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "",
      icon: { cid: "bafy", format: "png" },
      trustedProducts: { dim2: ["context", "some-future-grant"] },
    });
    assert.equal(
      result.ok,
      true,
      `>> FAIL: validateRootManifest unrecognised-grant-tolerated: a Host MUST ignore an unrecognised trustedProducts grant value and keep validating, per RFC line 492; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  test("tolerates a TLD-suffixed trustedProducts key (RFC line 494 — entry is inert, not invalid)", () => {
    const result = validateRootManifest({
      $v: 1,
      displayName: "DemoApp",
      description: "",
      icon: { cid: "bafy", format: "png" },
      trustedProducts: { "dim2.paseo": ["context"] },
    });
    assert.equal(
      result.ok,
      true,
      `>> FAIL: validateRootManifest tld-suffixed-key-inert: a TLD-suffixed trustedProducts key resolves to a name that does not exist and must be inert, not a validation error, per RFC line 494; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  test("rejects non-object inputs", () => {
    assert.equal(validateRootManifest(null).ok, false);
    assert.equal(validateRootManifest("string").ok, false);
    assert.equal(validateRootManifest([]).ok, false);
  });
});

const APP_V2_MANIFEST = {
  $v: 2,
  kind: "app",
  appVersion: [0, 1, 7],
  runtime: {
    kind: "polkavm",
    abiVersion: 1,
    entrypoint: "app.polkavm",
  },
  capabilities: {
    graphics: {
      abiVersion: 1,
      profile: "framebuffer",
      requiredFeatures: [],
    },
    deviceInput: {
      abiVersion: 1,
      requiredFeatures: ["pointer", "keyboard"],
    },
    audio: {
      abiVersion: 1,
      requiredFeatures: [],
    },
  },
};

describe("validateExecutableManifest — app", () => {
  test("accepts a minimal app manifest", () => {
    const result = validateExecutableManifest({ $v: 1, kind: "app", appVersion: [1, 0, 0] });
    assert.equal(result.ok, true);
  });

  test("accepts a 4-tuple appVersion with build tag", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "app", appVersion: [1, 0, 0, "deadbeef"],
    });
    assert.equal(result.ok, true);
  });

  test("rejects 2-element appVersion", () => {
    const result = validateExecutableManifest({ $v: 1, kind: "app", appVersion: [1, 0] });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("appVersion")));
  });

  test("rejects 5-element appVersion", () => {
    const result = validateExecutableManifest({ $v: 1, kind: "app", appVersion: [1, 0, 0, "tag", "extra"] });
    assert.equal(result.ok, false);
  });
});

describe("validateExecutableManifest — App v2", () => {
  test("accepts PolkaVM and web runtime variants", () => {
    assert.equal(validateExecutableManifest(APP_V2_MANIFEST).ok, true);
    assert.equal(
      validateExecutableManifest({
        $v: 2,
        kind: "app",
        appVersion: [1, 0, 0],
        runtime: { kind: "web", entrypoint: "index.html" },
      }).ok,
      true,
    );
  });

  test("rejects unknown required features and unsafe entrypoints", () => {
    const unknownFeature = structuredClone(APP_V2_MANIFEST);
    unknownFeature.capabilities.deviceInput.requiredFeatures.push("gamepad");
    const featureResult = validateExecutableManifest(unknownFeature);
    assert.equal(featureResult.ok, false);
    assert.ok(featureResult.errors.some((error) => error.includes("gamepad")));

    const unsafeEntrypoint = structuredClone(APP_V2_MANIFEST);
    unsafeEntrypoint.runtime.entrypoint = "../app.polkavm";
    const entrypointResult = validateExecutableManifest(unsafeEntrypoint);
    assert.equal(entrypointResult.ok, false);
    assert.ok(entrypointResult.errors.some((error) => error.includes("entrypoint")));
  });

  test("abiVersion: shape is an error, an unknown positive integer is a warning (#1403)", () => {
    const fields = [
      ["runtime.abiVersion", (m, v) => (m.runtime.abiVersion = v)],
      [
        "capabilities.graphics.abiVersion",
        (m, v) => (m.capabilities.graphics.abiVersion = v),
      ],
      [
        "capabilities.deviceInput.abiVersion",
        (m, v) => (m.capabilities.deviceInput = { abiVersion: v, requiredFeatures: [] }),
      ],
      [
        "capabilities.audio.abiVersion",
        (m, v) => (m.capabilities.audio = { abiVersion: v, requiredFeatures: [] }),
      ],
    ];
    for (const [field, set] of fields) {
      const ok1 = structuredClone(APP_V2_MANIFEST);
      set(ok1, 1);
      const r1 = validateExecutableManifest(ok1);
      assert.equal(r1.ok, true, field);
      assert.equal(r1.warnings, undefined, field);

      for (const v of [2, 3]) {
        const m = structuredClone(APP_V2_MANIFEST);
        set(m, v);
        const r = validateExecutableManifest(m);
        assert.equal(r.ok, true, `${field}=${v}`);
        assert.equal(r.warnings.length, 1, `${field}=${v}`);
        assert.ok(r.warnings[0].includes(field), r.warnings[0]);
        assert.ok(r.warnings[0].includes(`is ${v}`), r.warnings[0]);
        assert.ok(r.warnings[0].includes("accepts 1"), r.warnings[0]);
        assert.ok(r.warnings[0].includes("may refuse it at launch"), r.warnings[0]);
        if (field === "runtime.abiVersion") assert.ok(r.warnings[0].includes("ADR 0001"));
      }

      for (const v of [0, 1.5, "1", -1, undefined, null]) {
        const m = structuredClone(APP_V2_MANIFEST);
        set(m, v);
        const r = validateExecutableManifest(m);
        assert.equal(r.ok, false, `${field}=${JSON.stringify(v)}`);
        assert.ok(
          r.errors.some((e) => e.includes(field) && e.includes("positive integer")),
          `${field}=${JSON.stringify(v)}: ${r.errors}`,
        );
      }
    }
  });

  test("an abiVersion warning rides through validateProductConfig without failing it (#1403)", () => {
    const manifest = structuredClone(APP_V2_MANIFEST);
    manifest.runtime.abiVersion = 2;
    const config = structuredClone(VALID_CONFIG);
    const app = config.executables.find((e) => e.kind === "app");
    delete app.appVersion;
    app.manifest = manifest;
    const result = validateProductConfig(config);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.ok(result.warnings.some((w) => w.includes("runtime.abiVersion")));
  });

  test("accepts storage-buffer requirements within the raster profile ceilings", () => {
    const manifest = structuredClone(APP_V2_MANIFEST);
    manifest.capabilities.graphics.profile = "webgpu-raster";
    for (const requiredLimits of [
      { maxStorageBufferBindingSize: 1, maxStorageBuffersPerShaderStage: 1 },
      {
        maxStorageBufferBindingSize: 16 * 1024 * 1024,
        maxStorageBuffersPerShaderStage: 8,
      },
    ]) {
      manifest.capabilities.graphics.requiredLimits = requiredLimits;
      assert.equal(validateExecutableManifest(manifest).ok, true);
    }
  });

  test("rejects invalid storage-buffer minima and unknown GPU limits", () => {
    const manifest = structuredClone(APP_V2_MANIFEST);
    manifest.capabilities.graphics.profile = "webgpu-raster";
    for (const [name, ceiling] of [
      ["maxStorageBufferBindingSize", 16 * 1024 * 1024],
      ["maxStorageBuffersPerShaderStage", 8],
    ]) {
      for (const minimum of [0, -1, 0.5, ceiling + 1]) {
        manifest.capabilities.graphics.requiredLimits = { [name]: minimum };
        assert.equal(validateExecutableManifest(manifest).ok, false);
      }
    }
    manifest.capabilities.graphics.requiredLimits = {
      maxStorageTexturesPerShaderStage: 1,
    };
    assert.equal(validateExecutableManifest(manifest).ok, false);
  });

  test("rejects PolkaVM manifests without graphics", () => {
    const missingGraphics = structuredClone(APP_V2_MANIFEST);
    delete missingGraphics.capabilities.graphics;
    const result = validateExecutableManifest(missingGraphics);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.includes("graphics")));
  });
});

describe("validateExecutableManifest — widget", () => {
  test("accepts widget with height array", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "widget", appVersion: [1, 0, 0],
      dimensions: { height: [2, 4], width: 1 },
    });
    assert.equal(result.ok, true);
  });

  test("rejects widget missing dimensions", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "widget", appVersion: [1, 0, 0],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("dimensions")));
  });

  test("rejects widget with empty height array", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "widget", appVersion: [1, 0, 0],
      dimensions: { height: [], width: 1 },
    });
    assert.equal(result.ok, false);
  });

  test("rejects widget with non-integer height", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "widget", appVersion: [1, 0, 0],
      dimensions: { height: [2.5] },
    });
    assert.equal(result.ok, false);
  });

  test("accepts widget with height 0 (horizontal preset)", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "widget", appVersion: [1, 0, 0],
      dimensions: { height: [1, 2, 4, 0], width: 2 },
    });
    assert.equal(result.ok, true);
  });

  test("rejects widget with negative height", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "widget", appVersion: [1, 0, 0],
      dimensions: { height: [-1] },
    });
    assert.equal(result.ok, false);
  });
});

describe("validateExecutableManifest — funding", () => {
  test("accepts funding with a single recognised mode", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "funding", appVersion: [1, 0, 0], modes: ["CARD"],
    });
    assert.equal(result.ok, true);
  });

  test("accepts funding with all three modes", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "funding", appVersion: [1, 0, 0], modes: ["CARD", "BANK", "CRYPTO"],
    });
    assert.equal(result.ok, true);
  });

  test("rejects funding with missing modes", () => {
    const result = validateExecutableManifest({ $v: 1, kind: "funding", appVersion: [1, 0, 0] });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("modes")));
  });

  test("rejects funding with empty modes", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "funding", appVersion: [1, 0, 0], modes: [],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("non-empty")));
  });

  test("rejects funding with an unrecognised mode (strict on the publishing side)", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "funding", appVersion: [1, 0, 0], modes: ["CARD", "PAYPAL"],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("PAYPAL")));
  });

  test("rejects funding with lowercase mode values", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "funding", appVersion: [1, 0, 0], modes: ["card"],
    });
    assert.equal(result.ok, false);
  });
});

describe("validateExecutableManifest — worker", () => {
  test("accepts worker with chat=true, pocket=false", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "index.js", includes: { chat: true, pocket: false },
    });
    assert.equal(result.ok, true);
  });

  test("read path keeps the pre-#1714 entrypoint rule so published records stay valid", () => {
    const worker = (entrypoint) => validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0], entrypoint, includes: { chat: true, pocket: false },
    });
    for (const ok of ["./index.js", "a//index.js", "a/./index.js", "a\\index.js"]) {
      assert.equal(worker(ok).ok, true,
        `>> FAIL: tolerant read: entrypoint ${JSON.stringify(ok)} was accepted before #1714 and by hosts, so it must stay valid on read`);
    }
    for (const bad of ["/index.js", "../index.js", "a/../index.js"]) {
      assert.equal(worker(bad).ok, false,
        `>> FAIL: tolerant read: entrypoint ${JSON.stringify(bad)} escapes the archive and must still be rejected`);
    }
  });

  test("rejects worker missing entrypoint", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      includes: { chat: true, pocket: true },
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("entrypoint")));
  });

  test("rejects worker with both includes false", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "index.js", includes: { chat: false, pocket: false },
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("at least one of chat / pocket / funding")));
  });

  test("accepts a worker whose only ceiling is funding", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "index.js", includes: { chat: false, pocket: false, funding: true },
    });
    assert.equal(result.ok, true);
  });

  test("accepts a worker record published before funding existed", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "index.js", includes: { chat: false, pocket: true },
    });
    assert.equal(result.ok, true);
  });

  test("rejects a non-boolean funding ceiling", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "index.js", includes: { chat: true, pocket: false, funding: "yes" },
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("includes.funding")));
  });

  test("rejects worker entrypoint with leading slash", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "/abs/path.js", includes: { chat: true, pocket: false },
    });
    assert.equal(result.ok, false);
  });

  test("rejects worker entrypoint with '..' traversal", () => {
    const result = validateExecutableManifest({
      $v: 1, kind: "worker", appVersion: [1, 0, 0],
      entrypoint: "../escape.js", includes: { chat: true, pocket: false },
    });
    assert.equal(result.ok, false);
  });
});

test("validateExecutableManifest rejects unknown kind", () => {
  const result = validateExecutableManifest({ $v: 1, kind: "renderer", appVersion: [1, 0, 0] });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.includes("kind")));
});

const VALID_CONFIG = {
  domain: "demoapp.dot",
  displayName: "DemoApp",
  description: "Short description.",
  icon: { path: "./icon.png", format: "png" },
  executables: [
    { kind: "app", path: "./dist/app", appVersion: [1, 0, 0] },
    {
      kind: "widget", path: "./dist/widget", appVersion: [1, 0, 0],
      dimensions: { height: [2, 4], width: 1 },
    },
    { kind: "funding", path: "./dist/funding", appVersion: [1, 0, 0], modes: ["CARD", "BANK"] },
    {
      kind: "worker", path: "./dist/worker", appVersion: [1, 0, 0],
      entrypoint: "index.js", includes: { chat: true, pocket: false },
    },
  ],
};

describe("validateProductConfig", () => {
  test("accepts a full four-variant config", () => {
    const result = validateProductConfig(VALID_CONFIG);
    assert.equal(result.ok, true);
  });

  // #1487: an unknown top-level field must be reported, not silently
  // dropped — a typo'd or unsupported key deploys green today and the
  // field simply never reaches chain (this is how #1484 presented).
  test("rejects an unknown top-level field", () => {
    const result = validateProductConfig({ ...VALID_CONFIG, banana: "oops" });
    assert.equal(
      result.ok,
      false,
      ">> FAIL: validateProductConfig unknown-top-level-field: a config carrying an unrecognised top-level key must not validate silently",
    );
    assert.ok(
      result.errors.some((e) => e.includes("unknown field 'banana'")),
      `>> FAIL: validateProductConfig unknown-top-level-field: expected an error naming the offending field 'banana'; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  test("rejects a misspelled known field ('trustedProduct' singular) as unknown — the exact #1484 failure mode", () => {
    const { trustedProducts, ...rest } = VALID_CONFIG;
    const result = validateProductConfig({
      ...rest,
      trustedProduct: { dim2: ["context"] },
    });
    assert.equal(
      result.ok,
      false,
      ">> FAIL: validateProductConfig typo-top-level-field: a typo'd field name (trustedProduct vs trustedProducts) must be reported, not silently ignored",
    );
    assert.ok(
      result.errors.some((e) => e.includes("unknown field 'trustedProduct'")),
      `>> FAIL: validateProductConfig typo-top-level-field: expected an error naming the typo'd field 'trustedProduct'; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  test("reports every unknown top-level field, not just the first", () => {
    const result = validateProductConfig({
      ...VALID_CONFIG,
      banana: "oops",
      kiwi: "also oops",
    });
    assert.equal(result.ok, false, ">> FAIL: validateProductConfig multiple-unknown-top-level-fields: expected rejection");
    assert.ok(
      result.errors.some((e) => e.includes("'banana'")) &&
        result.errors.some((e) => e.includes("'kiwi'")),
      `>> FAIL: validateProductConfig multiple-unknown-top-level-fields: expected an error naming each offending field; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  // A typo on a REQUIRED field is the case that compounds: the key is
  // unknown AND the field it was meant to be is now missing, so the operator
  // gets both messages. Worth pinning because the order matters — the
  // unknown-field check runs first, so the actionable "you wrote 'domian'"
  // leads and the generic "domain must be…" trails. The two tests above only
  // typo an optional field, where the second message never fires.
  test("a typo on a required field reports both the unknown key and the missing field", () => {
    const { domain, ...rest } = VALID_CONFIG;
    const result = validateProductConfig({ ...rest, domian: "myapp.dot" });
    assert.equal(result.ok, false, ">> FAIL: validateProductConfig required-field-typo: expected rejection");
    assert.ok(
      result.errors.some((e) => e.includes("unknown field 'domian'")),
      `>> FAIL: validateProductConfig required-field-typo: expected an error naming the typo'd key 'domian'; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
    assert.ok(
      result.errors.some((e) => e.includes("domain must be")),
      `>> FAIL: validateProductConfig required-field-typo: expected the missing-required-field error alongside the unknown-key one, so the operator sees what the key should have been; errors: ${result.ok ? "" : result.errors.join("; ")}`,
    );
  });

  // Regression guard: the new top-level-field check must not interfere with
  // the pre-existing, RFC-required strictness *within* known fields on this
  // (publish) side — icon.format (RFC line 337) and a trustedProducts grant
  // value (RFC line 338) both still MUST fail validation here, same as
  // before #1487.
  test("still rejects an unrecognised icon.format (RFC line 337 — strict on the publishing side, unchanged)", () => {
    const result = validateProductConfig({
      ...VALID_CONFIG,
      icon: { path: "./icon.png", format: "webp" },
    });
    assert.equal(
      result.ok,
      false,
      ">> FAIL: validateProductConfig icon-format-still-strict: publish-side icon.format strictness must be unaffected by the #1487 top-level-field fix",
    );
  });

  test("still rejects an unrecognised trustedProducts grant value (RFC line 338 — strict on the publishing side, unchanged)", () => {
    const result = validateProductConfig({
      ...VALID_CONFIG,
      trustedProducts: { dim2: ["some-future-grant"] },
    });
    assert.equal(
      result.ok,
      false,
      ">> FAIL: validateProductConfig grant-value-still-strict: publish-side trustedProducts grant strictness must be unaffected by the #1487 top-level-field fix",
    );
  });

  // The read-side tolerance for an unrecognised icon.format does not extend
  // to the publish side — publishers MUST NOT emit an unrecognised format.
  test("still rejects an unrecognised icon.format on the publish side", () => {
    const result = validateProductConfig({ ...VALID_CONFIG, icon: { path: "./icon.png", format: "webp" } });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("icon.format")));
  });

  test("rejects a domain without .dot suffix", () => {
    const result = validateProductConfig({ ...VALID_CONFIG, domain: "demoapp" });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("domain")));
  });

  // #paseo-tld: DotNS's TLD is per-environment (paseo-next-v2: "paseo") —
  // a config domain ending in .paseo must validate, not be rejected as if
  // ".dot" were the only legal suffix.
  test("accepts a domain with .paseo suffix (paseo-next-v2)", () => {
    const result = validateProductConfig({ ...VALID_CONFIG, domain: "demoapp.paseo" });
    assert.equal(result.ok, true,
      `>> FAIL: validateProductConfig .paseo: expected ok:true, got errors: ${JSON.stringify(result.ok ? [] : result.errors)}`);
  });

  // Domain validation is shape-based, not an enumerated TLD allowlist, so a
  // network DotNS has never been configured for validates with no code
  // change. This is the property that broke when previewnet's real TLD
  // changed underneath a hardcoded allowlist in bulletin-deploy (#1241).
  for (const tld of ["dot", "paseo", "example", "newnet"]) {
    test(`accepts a domain ending in an arbitrary well-formed TLD (.${tld})`, () => {
      const result = validateProductConfig({ ...VALID_CONFIG, domain: `demoapp.${tld}` });
      assert.equal(
        result.ok,
        true,
        `expected domain 'demoapp.${tld}' to validate; errors: ${result.ok ? "" : result.errors.join("; ")}`,
      );
    });
  }

  test("accepts a subdomain under an arbitrary well-formed TLD", () => {
    const result = validateProductConfig({ ...VALID_CONFIG, domain: "sub.demoapp.example" });
    assert.equal(result.ok, true);
  });

  // bulletin-deploy #1449 (folded into #1443): subname depth is observed at
  // deploy time (src/deploy.ts), not gated at schema-validation time —
  // validateProductConfig accepts a product-config domain at any nesting
  // depth, same as parseDomainName itself accepts any depth. There is no
  // cap and no override flag anywhere in this CLI.
  for (const domain of ["demoapp.dot", "worker.demoapp.dot", "worker.app.demoapp.dot", "a.b.c.d.dot"]) {
    test(`accepts domain '${domain}' regardless of subname nesting depth`, () => {
      const result = validateProductConfig({ ...VALID_CONFIG, domain });
      assert.equal(
        result.ok,
        true,
        `expected domain '${domain}' to validate; errors: ${result.ok ? "" : result.errors.join("; ")}`,
      );
    });
  }

  for (const domain of [
    "demoapp.d", // TLD shorter than 2 chars
    "demoapp.d0t", // digit in TLD
    "demoapp.do-t", // hyphen in TLD
    "demoapp.12", // all-digit TLD
    "demoapp.", // empty TLD
    "-demoapp.dot", // label starts with hyphen
    "demoapp-.dot", // label ends with hyphen
    "my..app.dot", // empty label
    "my_app.dot", // underscore not allowed
  ]) {
    test(`rejects malformed domain '${domain}'`, () => {
      const result = validateProductConfig({ ...VALID_CONFIG, domain });
      assert.equal(result.ok, false, `expected domain '${domain}' to be rejected`);
      assert.ok(result.errors.some((e) => e.includes("domain")));
    });
  }

  test("rejects empty executables array", () => {
    const result = validateProductConfig({ ...VALID_CONFIG, executables: [] });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("executables")));
  });

  test("rejects duplicate kinds", () => {
    const result = validateProductConfig({
      ...VALID_CONFIG,
      executables: [
        { kind: "app", path: "./a", appVersion: [1, 0, 0] },
        { kind: "app", path: "./b", appVersion: [1, 0, 0] },
      ],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.includes("duplicate kind")));
  });

  test("aggregates errors across multiple executables", () => {
    const result = validateProductConfig({
      ...VALID_CONFIG,
      executables: [
        { kind: "widget", path: "./w", appVersion: [1, 0, 0] }, // missing dimensions
        { kind: "funding", path: "./f", appVersion: [1, 0, 0], modes: [] }, // empty modes
        { kind: "worker", path: "./wk", appVersion: [1, 0, 0] }, // missing entrypoint + includes
      ],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.length >= 3);
  });
});

test("validateProductConfig accepts an App v2 manifest as the single version source", () => {
  const result = validateProductConfig({
    ...VALID_CONFIG,
    executables: [
      { kind: "app", path: "./dist/app", manifest: APP_V2_MANIFEST },
    ],
  });
  assert.equal(result.ok, true, result.ok ? "" : result.errors.join("; "));
});

test("validateProductConfig rejects duplicate App version sources", () => {
  const result = validateProductConfig({
    ...VALID_CONFIG,
    executables: [
      {
        kind: "app",
        path: "./dist/app",
        appVersion: [0, 1, 7],
        manifest: APP_V2_MANIFEST,
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("exactly one")));
});

test("defineConfig returns its input unchanged", () => {
  assert.equal(defineConfig(VALID_CONFIG), VALID_CONFIG);
});

const EXEC_PATHS = ["dist/app", "dist/widget", "dist/funding", "dist/worker"];
async function mkTmp(prefix) { return await fs.mkdtemp(path.join(os.tmpdir(), prefix)); }
async function seedFiles(dir, { icon = true, execs = EXEC_PATHS } = {}) {
  if (icon) await fs.writeFile(path.join(dir, "icon.png"), "x");
  for (const p of execs) await fs.mkdir(path.join(dir, p), { recursive: true });
}

describe("checkProductConfigFilesExist", () => {
  test("returns [] when the icon + every executable path exist", async () => {
    const dir = await mkTmp("pcfg-ok-");
    await seedFiles(dir);
    assert.deepEqual(await checkProductConfigFilesExist(VALID_CONFIG, dir), []);
  });

  test("flags a missing icon file", async () => {
    const dir = await mkTmp("pcfg-noicon-");
    await seedFiles(dir, { icon: false });
    const errs = await checkProductConfigFilesExist(VALID_CONFIG, dir);
    assert.equal(errs.length, 1, errs.join("; "));
    assert.ok(errs[0].includes("icon.path"), errs[0]);
  });

  test("flags each missing executable path", async () => {
    const dir = await mkTmp("pcfg-noexec-");
    await seedFiles(dir, { execs: ["dist/app"] }); // widget + funding + worker missing
    const errs = await checkProductConfigFilesExist(VALID_CONFIG, dir);
    assert.equal(errs.length, 3, errs.join("; "));
    assert.ok(errs.some(e => e.includes("widget")));
    assert.ok(errs.some(e => e.includes("funding")));
    assert.ok(errs.some(e => e.includes("worker")));
  });

  test("rejects an icon path that is a directory (must be a file)", async () => {
    const dir = await mkTmp("pcfg-icondir-");
    await fs.mkdir(path.join(dir, "icon.png"), { recursive: true });
    for (const p of EXEC_PATHS) await fs.mkdir(path.join(dir, p), { recursive: true });
    const errs = await checkProductConfigFilesExist(VALID_CONFIG, dir);
    assert.ok(errs.some(e => e.includes("not a file")), errs.join("; "));
  });
});

describe("preflightProductConfig", () => {
  // Use an explicit `path:` (not walk-up discovery) so the test is agnostic to
  // the repo's config filename (bulletin-deploy.config.* vs polkadot-app-deploy.config.*).
  async function writeConfig(dir, cfg) {
    const p = path.join(dir, "product.config.mjs");
    await fs.writeFile(p, `export default ${JSON.stringify(cfg)};`);
    return p;
  }

  test("returns null when no product config is present (contenthash-only deploy)", async () => {
    const dir = await mkTmp("pfl-none-");
    assert.equal(await preflightProductConfig({ cwd: dir }), null);
  });

  test("returns the loaded config when schema + files are all valid", async () => {
    const dir = await mkTmp("pfl-ok-");
    const cfgPath = await writeConfig(dir, VALID_CONFIG);
    await seedFiles(dir);
    const res = await preflightProductConfig({ path: cfgPath });
    assert.ok(res, "expected a loaded config");
    assert.equal(res.config.domain, "demoapp.dot");
  });

  test("throws up front (before deploy) when a referenced file is missing", async () => {
    const dir = await mkTmp("pfl-missing-");
    const cfgPath = await writeConfig(dir, VALID_CONFIG); // no icon / executables seeded
    await assert.rejects(
      () => preflightProductConfig({ path: cfgPath }),
      (e) => {
        assert.ok(e instanceof NonRetryableError, ">> FAIL: preflight-missing-file: expected NonRetryableError");
        assert.match(e.message, /preflight failed/);
        assert.match(e.message, /icon\.path/);
        return true;
      },
    );
  });

  test("throws on invalid schema (domain without .dot) up front", async () => {
    const dir = await mkTmp("pfl-badschema-");
    const cfgPath = await writeConfig(dir, { ...VALID_CONFIG, domain: "demoapp" });
    await seedFiles(dir);
    await assert.rejects(
      () => preflightProductConfig({ path: cfgPath }),
      (e) => {
        assert.ok(e instanceof NonRetryableError, ">> FAIL: preflight-bad-schema: expected NonRetryableError");
        assert.match(e.message, /domain/);
        return true;
      },
    );
  });
});

test("preflight writes the exact App v2 text-record bytes into the artifact", async () => {
  const dir = await mkTmp("pfl-app-v2-");
  const config = {
    ...VALID_CONFIG,
    executables: [
      { kind: "app", path: "./dist/app", manifest: APP_V2_MANIFEST },
    ],
  };
  const cfgPath = path.join(dir, "product.config.mjs");
  await fs.writeFile(cfgPath, `export default ${JSON.stringify(config)};`);
  await fs.writeFile(path.join(dir, "icon.png"), "x");
  await fs.mkdir(path.join(dir, "dist/app"), { recursive: true });

  await preflightProductConfig({ path: cfgPath });

  const embedded = await fs.readFile(path.join(dir, "dist/app/manifest.json"), "utf8");
  assert.equal(embedded, JSON.stringify(APP_V2_MANIFEST));
});

test("publish rejects changed App v2 embedded bytes before network work", async () => {
  const dir = await mkTmp("publish-app-v2-mismatch-");
  const config = {
    ...VALID_CONFIG,
    executables: [
      { kind: "app", path: "./dist/app", manifest: APP_V2_MANIFEST },
    ],
  };
  await fs.mkdir(path.join(dir, "dist/app"), { recursive: true });
  await fs.writeFile(path.join(dir, "dist/app/manifest.json"), "{}");

  await assert.rejects(
    () =>
      publishManifest({
        loaded: { config, sourcePath: path.join(dir, "bulletin-deploy.config.mjs") },
        domain: config.domain,
      }),
    (error) => {
      assert.match(error.message, /embedded manifest verification failed/);
      assert.match(error.message, /differs/);
      return true;
    },
  );
});

describe("assertWithinBudget", () => {
  test("ok when value fits", () => {
    const result = assertWithinBudget("k", "short", 100);
    assert.equal(result.ok, true);
    assert.equal(result.bytes, 5);
  });

  test("not ok when value exceeds budget", () => {
    const result = assertWithinBudget("k", "x".repeat(200), 100);
    assert.equal(result.ok, false);
  });
});

describe("getTextRecordBudgetBytes", () => {
  const PREV = process.env.BULLETIN_TEXT_BUDGET;
  test.afterEach(() => {
    if (PREV === undefined) delete process.env.BULLETIN_TEXT_BUDGET;
    else process.env.BULLETIN_TEXT_BUDGET = PREV;
  });

  test("defaults when env unset", () => {
    delete process.env.BULLETIN_TEXT_BUDGET;
    assert.equal(getTextRecordBudgetBytes(), DEFAULT_TEXT_RECORD_BUDGET_BYTES);
  });

  test("respects an explicit override", () => {
    process.env.BULLETIN_TEXT_BUDGET = "2048";
    assert.equal(getTextRecordBudgetBytes(), 2048);
  });

  test("falls back to default on garbage input", () => {
    process.env.BULLETIN_TEXT_BUDGET = "not-a-number";
    assert.equal(getTextRecordBudgetBytes(), DEFAULT_TEXT_RECORD_BUDGET_BYTES);
    process.env.BULLETIN_TEXT_BUDGET = "-5";
    assert.equal(getTextRecordBudgetBytes(), DEFAULT_TEXT_RECORD_BUDGET_BYTES);
  });
});

describe("pessimisticSizePreflight", () => {
  test("passes for a typical config under default budget", () => {
    const report = pessimisticSizePreflight(VALID_CONFIG);
    assert.equal(report.ok, true);
    // root + 4 executables
    assert.equal(report.checks.length, 5);
  });

  test("flags root manifest exceeding a tiny budget", () => {
    const config = {
      ...VALID_CONFIG,
      displayName: "X".repeat(2000),
    };
    const report = pessimisticSizePreflight(config, 256);
    assert.equal(report.ok, false);
    assert.ok(report.checks.some(c => c.key.endsWith("#manifest") && !c.ok));
  });

  test("root check byte count agrees with composeRoot's own serialisation", () => {
    // publish.ts and byte-budget.ts both compose the root manifest — this
    // pins them to the same shared composer (src/manifest/compose.ts) so a
    // future edit to one path can't silently drift from the other.
    const report = pessimisticSizePreflight(VALID_CONFIG);
    const rootCheck = report.checks.find((c) =>
      c.key.endsWith("#manifest"),
    );
    assert.ok(rootCheck);
    const expectedBytes = Buffer.byteLength(
      JSON.stringify(composeRoot(VALID_CONFIG, PLACEHOLDER_CID)),
      "utf8",
    );
    assert.equal(rootCheck.bytes, expectedBytes);
  });
});

// ---------------------------------------------------------------------------
// #1484: composeRoot's normalizeTrustedProducts() decides what the host sees
// as "no grants" (absence / {} / a per-key []), and pins the deterministic
// key+grant ordering that keeps setTextRecord's skip-if-unchanged pre-check
// working when a config is merely reordered, not substantively changed.
// ---------------------------------------------------------------------------
describe("composeRoot — trustedProducts (#1484)", () => {
  test("includes an exact trustedProducts object when the config sets one", () => {
    const config = { ...VALID_CONFIG, trustedProducts: { dim2: ["context"] } };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(manifest, {
      $v: 1,
      displayName: VALID_CONFIG.displayName,
      description: VALID_CONFIG.description,
      icon: { cid: PLACEHOLDER_CID, format: VALID_CONFIG.icon.format },
      trustedProducts: { dim2: ["context"] },
    });
  });

  test("omits trustedProducts entirely when the config doesn't set it", () => {
    const manifest = composeRoot(VALID_CONFIG, PLACEHOLDER_CID);
    assert.equal(
      "trustedProducts" in manifest,
      false,
      ">> FAIL: composeRoot trustedProducts-absent: field must not appear on the manifest at all when the config never sets it",
    );
  });

  test("omits trustedProducts when the config sets an empty object", () => {
    const config = { ...VALID_CONFIG, trustedProducts: {} };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.equal(
      "trustedProducts" in manifest,
      false,
      ">> FAIL: composeRoot trustedProducts-empty-object: {} must normalize to field-absent, not an empty-object literal",
    );
  });

  test("omits trustedProducts when every key's grant array is empty", () => {
    const config = { ...VALID_CONFIG, trustedProducts: { dim2: [] } };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.equal(
      "trustedProducts" in manifest,
      false,
      ">> FAIL: composeRoot trustedProducts-per-key-empty: a key with an empty grant array must be dropped, and dropping the only key must drop the field entirely",
    );
  });

  test("de-duplicates grants within a key", () => {
    const config = {
      ...VALID_CONFIG,
      trustedProducts: { dim2: ["context", "context"] },
    };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(manifest.trustedProducts, { dim2: ["context"] });
  });

  test("sorts keys and grants so config ordering doesn't affect the serialised record", () => {
    const configA = {
      ...VALID_CONFIG,
      trustedProducts: { zed: ["storage", "all"], alpha: ["context"] },
    };
    const configB = {
      ...VALID_CONFIG,
      trustedProducts: { alpha: ["context"], zed: ["all", "storage"] },
    };
    assert.equal(
      JSON.stringify(composeRoot(configA, PLACEHOLDER_CID)),
      JSON.stringify(composeRoot(configB, PLACEHOLDER_CID)),
      ">> FAIL: composeRoot trustedProducts-ordering: differently-ordered but equivalent configs must serialise identically, or setTextRecord's skip-if-unchanged pre-check would bill a pointless on-chain write on every reorder",
    );
  });

  // RFC line 142: "all" is a superset, not a peer — ["all", "storage"] IS
  // ["all"]. Collapsing it both saves bytes against the only unbounded field
  // in the 1024-byte budget, and keeps a purely cosmetic tidy-up from
  // producing different bytes and defeating setTextRecord's
  // skip-if-unchanged pre-check.
  test("collapses a grant array containing 'all' down to exactly ['all']", () => {
    const config = {
      ...VALID_CONFIG,
      trustedProducts: { dim2: ["all", "storage"] },
    };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(
      manifest.trustedProducts,
      { dim2: ["all"] },
      ">> FAIL: composeRoot trustedProducts-all-superset: ['all','storage'] must collapse to ['all'] per RFC 142",
    );
  });

  test("leaves a grant array of just ['all'] unchanged", () => {
    const config = { ...VALID_CONFIG, trustedProducts: { dim2: ["all"] } };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(
      manifest.trustedProducts,
      { dim2: ["all"] },
      ">> FAIL: composeRoot trustedProducts-all-alone: ['all'] must stay ['all']",
    );
  });

  test("leaves a grant array with no 'all' unchanged apart from sorting", () => {
    const config = {
      ...VALID_CONFIG,
      trustedProducts: { dim2: ["storage", "context"] },
    };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(
      manifest.trustedProducts,
      { dim2: ["context", "storage"] },
      ">> FAIL: composeRoot trustedProducts-no-all: a grant array without 'all' must keep every recognised value, just sorted",
    );
  });

  // RFC line 143: "A product listing itself is ignored." composeRoot has the
  // full ProductConfig in hand, so the product's own bare label — domain up
  // to the first '.' — is knowable without a chain call.
  test("drops a key equal to the product's own label", () => {
    const config = {
      ...VALID_CONFIG, // domain: "demoapp.dot"
      trustedProducts: { demoapp: ["all"], wallet: ["storage"] },
    };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(
      manifest.trustedProducts,
      { wallet: ["storage"] },
      ">> FAIL: composeRoot trustedProducts-self-listing: a key equal to the product's own bare label must be dropped per RFC 143",
    );
  });

  test("omits trustedProducts entirely when the only key is the self-listing", () => {
    const config = {
      ...VALID_CONFIG, // domain: "demoapp.dot"
      trustedProducts: { demoapp: ["all"] },
    };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.equal(
      "trustedProducts" in manifest,
      false,
      ">> FAIL: composeRoot trustedProducts-self-listing-only-key: dropping the only key (the self-listing) must omit the field entirely, exactly like {}",
    );
  });

  // #1608: one config, two names. `dim2next` is a grant on dim2.paseo and a self-listing on dim2next.paseo.
  test("selfListedKeys names the key composeRoot drops for this domain", () => {
    const trustedProducts = { stash: ["storage"], dim2next: ["context"] };
    assert.deepEqual(selfListedKeys({ ...VALID_CONFIG, domain: "dim2next.paseo", trustedProducts }), ["dim2next"], ">> FAIL: the dropped self-listing must be reported, or the deploy log hides it (#1608)");
    assert.deepEqual(selfListedKeys({ ...VALID_CONFIG, domain: "dim2.paseo", trustedProducts }), [], ">> FAIL: a grant to another product is not a self-listing");
    assert.deepEqual(selfListedKeys(VALID_CONFIG), [], ">> FAIL: no trustedProducts means nothing to report");
  });

  test("drops a self-listing key case-insensitively", () => {
    const config = {
      ...VALID_CONFIG, // domain: "demoapp.dot"
      trustedProducts: { demoapp: ["all"], wallet: ["storage"] },
    };
    const upperDomainConfig = { ...config, domain: "DemoApp.dot" };
    const manifest = composeRoot(upperDomainConfig, PLACEHOLDER_CID);
    assert.deepEqual(
      manifest.trustedProducts,
      { wallet: ["storage"] },
      ">> FAIL: composeRoot trustedProducts-self-listing-case-insensitive: the self-listing match between config.domain's label and a trustedProducts key must be case-insensitive",
    );
  });

  // Subname depth is deliberately unchecked (#1449), so a config domain can
  // carry a modality subname. The product is then the label under the TLD,
  // not the first one — reading the first segment would drop a grant issued
  // to a different product that happens to share that subname's name.
  test("takes the self-label from under the TLD, not the first segment, on a deep domain", () => {
    const config = {
      ...VALID_CONFIG,
      domain: "worker.demoapp.dot",
      trustedProducts: { worker: ["storage"], demoapp: ["all"] },
    };
    const manifest = composeRoot(config, PLACEHOLDER_CID);
    assert.deepEqual(
      manifest.trustedProducts,
      { worker: ["storage"] },
      ">> FAIL: composeRoot trustedProducts-self-listing-deep-domain: on 'worker.demoapp.dot' the product is 'demoapp', so only that key may be dropped — dropping 'worker' would silently lose a grant to an unrelated product of that name",
    );
  });
});

describe("pessimisticSizePreflight — trustedProducts (#1484)", () => {
  // Many keys x all three grants each, so the composed root JSON grows well
  // past a small explicit budget without relying on BULLETIN_TEXT_BUDGET.
  function bigTrustedProducts(n) {
    const out = {};
    for (let i = 0; i < n; i++) {
      out[`product${String(i).padStart(3, "0")}dim`] = [
        "all",
        "storage",
        "context",
      ];
    }
    return out;
  }

  test("a large trustedProducts pushes the #manifest check over budget", () => {
    const config = {
      ...VALID_CONFIG,
      trustedProducts: bigTrustedProducts(20),
    };
    const bytesWithField = Buffer.byteLength(
      JSON.stringify(composeRoot(config, PLACEHOLDER_CID)),
      "utf8",
    );
    const budget = bytesWithField - 1;

    const report = pessimisticSizePreflight(config, budget);
    const manifestCheck = report.checks.find((c) =>
      c.key.endsWith("#manifest"),
    );
    assert.ok(manifestCheck, ">> FAIL: pessimisticSizePreflight trustedProducts-over-budget: expected a '#manifest' check in the report");
    assert.equal(
      manifestCheck.ok,
      false,
      ">> FAIL: pessimisticSizePreflight trustedProducts-over-budget: composeRoot's shared use in the preflight must count trustedProducts bytes, but the #manifest check still passed",
    );
    assert.equal(report.ok, false);
  });

  test("the same budget passes once trustedProducts is absent (mirror)", () => {
    const configWithField = {
      ...VALID_CONFIG,
      trustedProducts: bigTrustedProducts(20),
    };
    const bytesWithField = Buffer.byteLength(
      JSON.stringify(composeRoot(configWithField, PLACEHOLDER_CID)),
      "utf8",
    );
    const budget = bytesWithField - 1;

    const configWithoutField = { ...VALID_CONFIG };
    delete configWithoutField.trustedProducts;

    const report = pessimisticSizePreflight(configWithoutField, budget);
    const manifestCheck = report.checks.find((c) =>
      c.key.endsWith("#manifest"),
    );
    assert.ok(manifestCheck, ">> FAIL: pessimisticSizePreflight trustedProducts-absent-mirror: expected a '#manifest' check in the report");
    assert.equal(
      manifestCheck.ok,
      true,
      ">> FAIL: pessimisticSizePreflight trustedProducts-absent-mirror: the same budget that failed with trustedProducts present must pass once it's absent",
    );
  });
});

async function tmpDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("loadProductConfig — auto-discovery", () => {
  test("loads a .ts config via jiti", async (t) => {
    const dir = await tmpDir(t, "product-config-ts-");
    const configPath = path.join(dir, "polkadot-app-deploy.config.ts");
    await fs.writeFile(
      configPath,
      `export default ${JSON.stringify(VALID_CONFIG, null, 2)};\n`,
    );
    const { config, sourcePath } = await loadProductConfig({ cwd: dir });
    assert.equal(sourcePath, configPath);
    assert.equal(config.domain, "demoapp.dot");
    assert.equal(config.executables.length, 4);
  });

  test("loads a .mjs config natively", async (t) => {
    const dir = await tmpDir(t, "product-config-mjs-");
    const configPath = path.join(dir, "polkadot-app-deploy.config.mjs");
    await fs.writeFile(
      configPath,
      `export default ${JSON.stringify(VALID_CONFIG, null, 2)};\n`,
    );
    const { config } = await loadProductConfig({ cwd: dir });
    assert.equal(config.domain, "demoapp.dot");
  });

  test("prints abiVersion warnings without throwing (#1403)", async (t) => {
    const dir = await tmpDir(t, "product-config-abi-warn-");
    const manifest = structuredClone(APP_V2_MANIFEST);
    manifest.runtime.abiVersion = 2;
    const config = structuredClone(VALID_CONFIG);
    const app = config.executables.find((e) => e.kind === "app");
    delete app.appVersion;
    app.manifest = manifest;
    await fs.writeFile(
      path.join(dir, "polkadot-app-deploy.config.mjs"),
      `export default ${JSON.stringify(config, null, 2)};\n`,
    );
    const warned = [];
    t.mock.method(console, "warn", (msg) => warned.push(String(msg)));
    const loaded = await loadProductConfig({ cwd: dir });
    assert.equal(loaded.config.domain, "demoapp.dot");
    assert.equal(warned.length, 1);
    assert.ok(warned[0].includes("runtime.abiVersion"));
  });

  test("throws NonRetryableError when no config is present", async (t) => {
    const dir = await tmpDir(t, "product-config-missing-");
    await assert.rejects(
      () => loadProductConfig({ cwd: dir }),
      err => err.name === "NonRetryableError",
    );
  });

  test("surfaces schema errors from an invalid config", async (t) => {
    const dir = await tmpDir(t, "product-config-invalid-");
    const configPath = path.join(dir, "polkadot-app-deploy.config.ts");
    await fs.writeFile(
      configPath,
      `export default ${JSON.stringify({ ...VALID_CONFIG, domain: "no-suffix" }, null, 2)};\n`,
    );
    await assert.rejects(
      () => loadProductConfig({ cwd: dir }),
      err => err.message.includes("domain"),
    );
  });

  test("#1103: a config that throws '<VAR> is required' surfaces a friendly NonRetryableError with an env-var hint, preserving the original message", async (t) => {
    const dir = await tmpDir(t, "product-config-throws-required-");
    const configPath = path.join(dir, "polkadot-app-deploy.config.ts");
    await fs.writeFile(
      configPath,
      `if (!process.env.APP_DOTNS_DOMAIN) throw new Error("APP_DOTNS_DOMAIN is required");\nexport default ${JSON.stringify(VALID_CONFIG, null, 2)};\n`,
    );
    await assert.rejects(
      () => loadProductConfig({ cwd: dir }),
      err => {
        assert.equal(err.name, "NonRetryableError", `>> FAIL: config-throws-required: expected NonRetryableError, got ${err.name}`);
        assert.match(err.message, /threw while loading: APP_DOTNS_DOMAIN is required/, `>> FAIL: config-throws-required: friendly wrapper missing or original message not preserved (got "${err.message}")`);
        assert.match(err.message, /Hint: set the APP_DOTNS_DOMAIN environment variable\./, `>> FAIL: config-throws-required: expected env-var hint (got "${err.message}")`);
        return true;
      },
    );
  });

  test("#1103: a config that throws a non-'required' shape surfaces the friendly wrapper with no false hint", async (t) => {
    const dir = await tmpDir(t, "product-config-throws-other-");
    const configPath = path.join(dir, "polkadot-app-deploy.config.ts");
    await fs.writeFile(
      configPath,
      `throw new Error("Cannot read properties of undefined (reading 'foo')");\nexport default ${JSON.stringify(VALID_CONFIG, null, 2)};\n`,
    );
    await assert.rejects(
      () => loadProductConfig({ cwd: dir }),
      err => {
        assert.equal(err.name, "NonRetryableError", `>> FAIL: config-throws-other: expected NonRetryableError, got ${err.name}`);
        assert.match(err.message, /threw while loading: Cannot read properties of undefined \(reading 'foo'\)/, `>> FAIL: config-throws-other: friendly wrapper missing or original message not preserved (got "${err.message}")`);
        assert.ok(!/Hint:/.test(err.message), `>> FAIL: config-throws-other: unexpected env-var hint on a non-required-shape message (got "${err.message}")`);
        return true;
      },
    );
  });
});

describe("formatConfigLoadError — pure helper", () => {
  test("'<VAR> is required' shape produces the friendly wrapper + hint, preserving the original message", () => {
    const message = formatConfigLoadError(
      "/proj/polkadot-app-deploy.config.ts",
      new Error("APP_DOTNS_DOMAIN is required"),
    );
    assert.match(message, /^Your polkadot-app-deploy\.config\.ts threw while loading: APP_DOTNS_DOMAIN is required\. Check its required env vars \/ inputs\./, `>> FAIL: formatConfigLoadError required-shape: unexpected message shape (got "${message}")`);
    assert.match(message, /Hint: set the APP_DOTNS_DOMAIN environment variable\.$/, `>> FAIL: formatConfigLoadError required-shape: missing hint (got "${message}")`);
  });

  test("'missing env var X' shape also produces a hint", () => {
    const message = formatConfigLoadError(
      "/proj/polkadot-app-deploy.config.js",
      new Error("missing env var API_KEY"),
    );
    assert.match(message, /Hint: set the API_KEY environment variable\.$/, `>> FAIL: formatConfigLoadError missing-env-var shape: expected API_KEY hint (got "${message}")`);
  });

  test("a non-'required' shape produces the wrapper with no hint", () => {
    const message = formatConfigLoadError(
      "/proj/polkadot-app-deploy.config.mjs",
      new Error("Cannot read properties of undefined (reading 'foo')"),
    );
    assert.equal(
      message,
      "Your polkadot-app-deploy.config.mjs threw while loading: Cannot read properties of undefined (reading 'foo'). Check its required env vars / inputs.",
      `>> FAIL: formatConfigLoadError non-required-shape: unexpected message (got "${message}")`,
    );
  });

  test("a thrown non-Error value is stringified, not [object Object]", () => {
    const message = formatConfigLoadError("/proj/polkadot-app-deploy.config.ts", "plain string throw");
    assert.match(message, /threw while loading: plain string throw\./, `>> FAIL: formatConfigLoadError non-Error throw: expected stringified value (got "${message}")`);
  });
});

// The schema validator no longer enumerates TLDs (shape only), so a typo'd
// TLD like ".dto" validates as well-formed and reaches the publish layer.
// This guard is the only thing that names the mismatch; uncaught, the full
// mismatched domain flows into ensureContentResolver, which appends the env
// TLD again and namehashes a compound nobody owns, surfacing as an opaque
// not-the-owner revert from deep inside a chain call.
describe("manifest/publish.ts: the wrong-env-TLD guard", () => {
  for (const { domain, tld, expected, why } of [
    { domain: "myapp.paseo", tld: "paseo", expected: true, why: "the env's own TLD must pass" },
    { domain: "myapp.dto", tld: "paseo", expected: false, why: "a typo'd TLD must be rejected here — the schema validator no longer enumerates TLDs" },
    { domain: "myapp.dot", tld: "paseo", expected: false, why: "another environment's real TLD is still wrong for THIS env" },
    { domain: "MyApp.PASEO", tld: "paseo", expected: true, why: "must match case-insensitively, like stripTldSuffix and DOMAIN_RE" },
    { domain: "paseo", tld: "paseo", expected: false, why: "the bare TLD carries no label, so it is a mismatch not a match" },
    { domain: "myapp.paseo.dot", tld: "paseo", expected: false, why: "the TLD must be the FINAL segment, not merely present" },
  ]) {
    test(`domainMatchesEnvTld("${domain}", "${tld}") === ${expected}`, () => {
      assert.strictEqual(domainMatchesEnvTld(domain, tld), expected,
        `>> FAIL: manifest/publish.ts domainMatchesEnvTld("${domain}", "${tld}") should be ${expected}: ${why}`);
    });
  }
});

// ---------------------------------------------------------------------------
// Perf win: registerSubdomain already sets a fresh subname's resolver to the
// content resolver atomically (setSubnodeOwner + setResolver, batched via
// Utility.batch_all — see dotns.ts registerSubdomain). The manifest publish
// loop used to call ensureContentResolver unconditionally right after the
// register-or-not branch, wasting one chain read per executable on every
// fresh deploy. registerOrEnsureResolver is the extracted decision (only the
// already-owned branch still calls ensureContentResolver — a pre-existing
// subname can have a stale/unset resolver) — pulled out of publishManifest
// and given an injectable dotns-like interface specifically so this
// call-count regression can be pinned without a live chain connection
// (publishManifest itself always calls it with a real DotNS instance, which
// needs one).
// ---------------------------------------------------------------------------
describe("registerOrEnsureResolver (resolver-read skip)", () => {
  function mockDotns() {
    const calls = { registerSubdomain: 0, ensureContentResolver: 0 };
    return {
      calls,
      async registerSubdomain(sublabel, parentLabel) {
        calls.registerSubdomain++;
        return { sublabel, parentLabel, owner: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY" };
      },
      async ensureContentResolver(domainName) {
        calls.ensureContentResolver++;
        return { changed: true };
      },
    };
  }

  test("fresh register (owned:false, no owner): calls registerSubdomain, does NOT call ensureContentResolver", async () => {
    const dotns = mockDotns();
    const result = await registerOrEnsureResolver(dotns, { owned: false, owner: null }, "app", "demoapp", "demoapp.dot");
    assert.equal(result.registered, true, ">> FAIL: registerOrEnsureResolver fresh-register: expected registered:true");
    assert.equal(dotns.calls.registerSubdomain, 1, ">> FAIL: registerOrEnsureResolver fresh-register: registerSubdomain must be called exactly once");
    assert.equal(dotns.calls.ensureContentResolver, 0, ">> FAIL: registerOrEnsureResolver fresh-register: ensureContentResolver must NOT be called — registerSubdomain already batches setResolver atomically (dotns.ts), calling it again is exactly the redundant chain read this port removes");
  });

  test("already owned (owned:true): calls ensureContentResolver, does NOT call registerSubdomain", async () => {
    const dotns = mockDotns();
    const result = await registerOrEnsureResolver(dotns, { owned: true, owner: "5FexistingOwner" }, "widget", "demoapp", "demoapp.dot");
    assert.equal(result.registered, false, ">> FAIL: registerOrEnsureResolver already-owned: expected registered:false");
    assert.equal(dotns.calls.ensureContentResolver, 1, ">> FAIL: registerOrEnsureResolver already-owned: ensureContentResolver must be called exactly once — a pre-existing subname can have a stale/unset resolver");
    assert.equal(dotns.calls.registerSubdomain, 0, ">> FAIL: registerOrEnsureResolver already-owned: registerSubdomain must NOT be called for an already-owned subname");
  });

  test("owned by someone else (owned:false, owner set): throws NonRetryableError, calls neither", async () => {
    const dotns = mockDotns();
    await assert.rejects(
      () => registerOrEnsureResolver(dotns, { owned: false, owner: "5FconflictingOwner" }, "worker", "demoapp", "demoapp.dot"),
      (e) => {
        assert.ok(e instanceof NonRetryableError, ">> FAIL: registerOrEnsureResolver owner-conflict: expected NonRetryableError");
        assert.match(e.message, /worker\.demoapp\.dot is owned by 5FconflictingOwner/, ">> FAIL: registerOrEnsureResolver owner-conflict: error message must name the conflicting owner and subname");
        return true;
      },
    );
    assert.equal(dotns.calls.registerSubdomain, 0, ">> FAIL: registerOrEnsureResolver owner-conflict: registerSubdomain must NOT be called");
    assert.equal(dotns.calls.ensureContentResolver, 0, ">> FAIL: registerOrEnsureResolver owner-conflict: ensureContentResolver must NOT be called");
  });
});

// ---------------------------------------------------------------------------
// #1094: manifest publish uploaded the icon/executables to the DEFAULT
// Bulletin RPC, ignoring the deploy's --env/--rpc — storeFile/storeDirectory
// are called with no client of their own, so they fall back to whatever
// getProvider() reads off the module-level bulletinSelection. Asserting
// bulletinSelection.endpoints directly after publishManifest is not a hollow proxy:
// storeFile/storeDirectory connect to exactly bulletinSelection.endpoints[0].
//
// Each test seeds the selection with an unrelated endpoint first — the
// state a standalone publishManifest() call can start from after an earlier
// deploy() in the same process. A broken icon path makes publishManifest throw
// immediately after resolving+setting the endpoint (readFileOrThrow), before
// any chain call. The published descriptors answer 503, so publishManifest
// uses the shipped stack copies and the tests need no network.
describe("publishManifest — Bulletin endpoint resolution (#1094)", () => {
  const SEED = ["wss://seed.example"];
  const ICON_ERROR = (err) => err.name === "NonRetryableError" && /Cannot read icon/.test(err.message);

  function isolate(t) {
    const before = bulletinSelection.endpoints;
    const realFetch = globalThis.fetch;
    const realError = console.error;
    globalThis.fetch = async () => new Response(null, { status: 503 });
    console.error = () => {};
    t.after(() => {
      setBulletinEndpoints(before);
      globalThis.fetch = realFetch;
      console.error = realError;
    });
    setBulletinEndpoints(SEED);
  }

  async function loadedConfig(t, prefix, domain) {
    const dir = await tmpDir(t, prefix);
    return {
      config: {
        ...VALID_CONFIG,
        domain,
        icon: { path: "./missing-icon.png", format: "png" },
        executables: [],
      },
      sourcePath: path.join(dir, "polkadot-app-deploy.config.mjs"),
    };
  }

  test("resolves the selected env's Bulletin endpoint before storeFile/storeDirectory run, not the module default", async (t) => {
    isolate(t);
    const stack = readShippedStack("pcf-devnet");
    const domain = `manifestrpctest.${stack.tld}`;
    const loaded = await loadedConfig(t, "product-manifest-rpc-", domain);

    await assert.rejects(
      () => publishManifest({ loaded, domain, env: "pcf-devnet" }),
      ICON_ERROR,
      ">> FAIL: publishManifest #1094 setup: expected the icon read to fail (fixture icon is intentionally missing) — check the fixture path, not the fix",
    );

    assert.notDeepStrictEqual(stack.chains.Bulletin.rpc, readShippedStack(DEFAULT_STACK_ID).chains.Bulletin.rpc,
      ">> FAIL: publishManifest #1094 setup: pcf-devnet and the default stack share a Bulletin endpoint, so this test cannot tell them apart");
    assert.deepStrictEqual(
      bulletinSelection.endpoints,
      stack.chains.Bulletin.rpc,
      ">> FAIL: publishManifest #1094: the Bulletin endpoints must be set to the selected stack's ('pcf-devnet') before storeFile/storeDirectory run — they were left at the previous value, which is exactly what storeFile/storeDirectory would connect to (getProvider() has no client of its own)",
    );
  });

  test("an --rpc override wins even against a non-default env, with the env endpoint kept as fail-over backup", async (t) => {
    isolate(t);
    const stack = readShippedStack("pcf-devnet");
    const domain = `manifestrpctest.${stack.tld}`;
    const loaded = await loadedConfig(t, "product-manifest-rpc-override-", domain);

    await assert.rejects(
      () => publishManifest({ loaded, domain, env: "pcf-devnet", rpc: "wss://custom-override.example" }),
      ICON_ERROR,
      ">> FAIL: publishManifest #1094 rpc-override setup: expected the icon read to fail (fixture icon is intentionally missing) — check the fixture path, not the fix",
    );

    assert.deepStrictEqual(
      bulletinSelection.endpoints,
      ["wss://custom-override.example", ...stack.chains.Bulletin.rpc],
      ">> FAIL: publishManifest #1094 rpc-override: an explicit --rpc must win over the selected stack's own endpoints, with the stack endpoints kept behind it as fail-over backups",
    );
  });

  test("a stack passed as a descriptor file drives the endpoint without --env", async (t) => {
    isolate(t);
    const stack = readShippedStack("pcf-devnet");
    const domain = `manifestrpctest.${stack.tld}`;
    const loaded = await loadedConfig(t, "product-manifest-rpc-stack-", domain);

    await assert.rejects(
      () => publishManifest({ loaded, domain, stack: ".trinity/pcf-devnet.json" }),
      ICON_ERROR,
      ">> FAIL: publishManifest #1094 stack-option setup: expected the icon read to fail (fixture icon is intentionally missing) — check the fixture path, not the fix",
    );

    assert.deepStrictEqual(
      bulletinSelection.endpoints,
      stack.chains.Bulletin.rpc,
      ">> FAIL: publishManifest #1094 stack-option: the `stack` option must select the Bulletin endpoints the same way --env does",
    );
  });

  test("default env (no --env/--rpc passed) resolves to the SAME endpoint deploy() itself would use — non-regression", async (t) => {
    isolate(t);
    const stack = readShippedStack(DEFAULT_STACK_ID);
    // #1156: the domain must carry the default stack's TLD, or the env-TLD guard
    // fires before this test gets to the icon read.
    const domain = `manifestrpctest.${stack.tld}`;
    const loaded = await loadedConfig(t, "product-manifest-rpc-default-", domain);

    await assert.rejects(
      () => publishManifest({ loaded, domain }),
      ICON_ERROR,
      ">> FAIL: publishManifest #1094 default-env setup: expected the icon read to fail (fixture icon is intentionally missing) — check the fixture path, not the fix",
    );

    // DEFAULT_STACK_ID is also deploy()'s default when --env is omitted.
    assert.deepStrictEqual(
      bulletinSelection.endpoints,
      stack.chains.Bulletin.rpc,
      ">> FAIL: publishManifest #1094 default-env: omitting --env must resolve to the default stack's OWN Bulletin endpoints, not retain the previous value",
    );
  });
});

describe("reconcileManifestDomain (#1572)", () => {
  test("bare CLI label + suffixed config domain matches (documented normal case)", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.doesNotThrow(
      () => reconcileManifestDomain("myapp.dot", "myapp", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      ">> FAIL: reconcileManifestDomain bare-label-matches-suffixed-config: a bare CLI label naming the same target as a .<tld>-suffixed config domain must not throw",
    );
  });

  test("both sides suffixed and identical matches", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.doesNotThrow(
      () => reconcileManifestDomain("myapp.dot", "myapp.dot", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      ">> FAIL: reconcileManifestDomain both-sides-suffixed-identical: two identical, already-suffixed domains must not throw",
    );
  });

  test("different labels throws, naming both raw values", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.throws(
      () => reconcileManifestDomain("padtesting-pr2.dot", "padtesting-pr", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      (error) => {
        assert.match(error.message, /padtesting-pr2/,
          ">> FAIL: reconcileManifestDomain different-labels-names-both: error must name the config's raw domain value");
        assert.match(error.message, /padtesting-pr\b/,
          ">> FAIL: reconcileManifestDomain different-labels-names-both: error must name the deploy target's raw value");
        return true;
      },
      ">> FAIL: reconcileManifestDomain different-labels-names-both: two genuinely different labels must throw",
    );
  });

  test("config domain carrying the wrong environment's TLD throws (does not weaken the env-TLD guard)", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.throws(
      () => reconcileManifestDomain("myapp.dot", "myapp", "paseo", "/cfg/polkadot-app-deploy.config.mjs"),
      /does not end in this environment's DotNS TLD/,
      ">> FAIL: reconcileManifestDomain wrong-env-tld-still-rejected: a config domain whose TLD is not the current env's TLD must still throw, even though both sides name the same label",
    );
  });

  test("deploy argument carrying a different known TLD throws", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.throws(
      () => reconcileManifestDomain("myapp.dot", "myapp.paseo", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      undefined,
      ">> FAIL: reconcileManifestDomain deploy-arg-wrong-known-tld: a deploy argument suffixed with a DIFFERENT known TLD than the env's must throw, not silently misparse",
    );
  });

  test("case differences match case-insensitively", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.doesNotThrow(
      () => reconcileManifestDomain("MyApp.DOT", "myapp", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      ">> FAIL: reconcileManifestDomain case-insensitive-match: differently-cased domains naming the same target must not throw",
    );
  });

  test("trailing-digit label (myapp2) bare vs suffixed config matches", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.doesNotThrow(
      () => reconcileManifestDomain("myapp2.dot", "myapp2", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      ">> FAIL: reconcileManifestDomain trailing-digit-label-matches: a bare label ending in a digit must match its suffixed config counterpart unchanged",
    );
  });

  test("subdomain-shaped deploy target matches an identically-shaped config domain", async () => {
    const { reconcileManifestDomain } = await import("../dist/manifest/publish.js");
    assert.doesNotThrow(
      () => reconcileManifestDomain("app.myapp.dot", "app.myapp", "dot", "/cfg/polkadot-app-deploy.config.mjs"),
      ">> FAIL: reconcileManifestDomain subdomain-shape-matches: a nested subname must normalize and compare the same as a top-level label",
    );
  });
});

describe("manifestSignerOptions", () => {
  const MNEMONIC = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";

  test("passes the mnemonic through when no product name is set", () => {
    assert.deepEqual(manifestSignerOptions({ mnemonic: MNEMONIC, derivationPath: "//a" }), { mnemonic: MNEMONIC, derivationPath: "//a" });
  });

  test("signs manifest writes as the product account under --product-name", () => {
    const r = manifestSignerOptions({ mnemonic: MNEMONIC, productName: "uid.paseo" });
    assert.equal(r.signerAddress, deriveProductSigner(MNEMONIC, "uid.paseo").ss58,
      ">> FAIL: setResolver on the registry is owner-only; the manifest must be signed by the same account deploy() registered the name with");
    assert.equal(r.mnemonic, undefined);
    assert.equal(r.localSigner, true);
  });
});

// Issue #1495. The manifest's icon and executables are billed to the storage account's Bulletin
// quota, so they must be stored by the SAME account the content upload used — on a chain whose
// shared pool holds no quota (no testnet authorizer), any divergence is a deploy that writes its
// content and then fails, or silently skips, the manifest half.
//
// publishManifest cannot call deploy()'s resolution directly (it runs as a separate step, from
// its own options), so the property under test is that both paths feed
// selectStorageReconnect the same thing: this asserts manifestSignerOptions' output resolves to
// the identical provider mode AND account as the options deploy() would hold at that point.
describe("publishManifest — storage identity matches the content upload (#1495)", () => {
  const PHRASE = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";

  test("--mnemonic: both halves upload from the deployer's own account", () => {
    const manifest = manifestSignerOptions({ mnemonic: PHRASE, derivationPath: "//deploy/3" });
    // What deploy() holds for the same invocation: no product name, no slot, so the mnemonic
    // passes through untouched (src/deploy.ts's resolveProductSigner returns null).
    const content = { mnemonic: PHRASE, derivationPath: "//deploy/3" };
    assert.equal(__selectStorageProviderModeForTest(manifest), "direct");
    assert.equal(__selectStorageProviderModeForTest(manifest), __selectStorageProviderModeForTest(content));
    assert.equal(manifest.mnemonic, content.mnemonic);
    assert.equal(manifest.derivationPath, content.derivationPath);
  });

  test("--product-name: the manifest stores from the product account, not the root mnemonic", () => {
    const manifest = manifestSignerOptions({ mnemonic: PHRASE, productName: "getcash" });
    // deploy() applies exactly this before selecting storage:
    //   options = { ...options, ...resolveProductSigner(options) }
    const content = { mnemonic: PHRASE, ...resolveProductSigner({ productName: "getcash", mnemonic: PHRASE }) };
    assert.equal(__selectStorageProviderModeForTest(manifest), "signer",
      ">> FAIL: under --product-name deploy() stores content from the product account (it swaps the signer before selecting storage). A manifest that falls back to the mnemonic's root account needs a second Bulletin grant nobody provisions.");
    assert.equal(__selectStorageProviderModeForTest(manifest), __selectStorageProviderModeForTest(content));
    assert.equal(manifest.signerAddress, content.signerAddress,
      ">> FAIL: the manifest's icon and executables must be stored by the same account as the content — the product account that owns the name.");
    assert.equal(manifest.signerAddress, deriveProductSigner(PHRASE, "getcash").ss58);
    assert.equal(manifest.mnemonic, undefined,
      ">> FAIL: leaving the mnemonic set would let it win the storage precedence over the product signer.");
  });

  test("login session: the allowance slot carries over to the manifest", () => {
    const slot = { storageSigner: { sign: () => {} }, storageSignerAddress: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY" };
    const manifest = manifestSignerOptions({ ...slot });
    assert.equal(__selectStorageProviderModeForTest(manifest), "storageSigner",
      ">> FAIL: a signed-in deploy stores content on the user's own Bulletin allowance slot; without the slot here the manifest silently falls back to the shared pool.");
    assert.equal(manifest.storageSignerAddress, slot.storageSignerAddress);
  });

  test("slot outranks the mnemonic, exactly as it does in deploy()", () => {
    const manifest = manifestSignerOptions({
      mnemonic: PHRASE,
      storageSigner: { sign: () => {} },
      storageSignerAddress: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
    });
    assert.equal(__selectStorageProviderModeForTest(manifest), "storageSigner",
      ">> FAIL: storage precedence is storageSigner > signer > mnemonic > pool on both paths; diverging here puts the two halves of one deploy on different accounts.");
  });

  test("no credentials at all: the shared pool is still the fallback", () => {
    assert.equal(__selectStorageProviderModeForTest(manifestSignerOptions({})), "pool");
  });
});

// #1708: a worker's Pocket card list (Pocket modality RFC, trinity-user-agents
// docs/rfcs/pocket-modality.md) reaches its executable record, and is checked
// the way hosts check it: one invalid card makes a host drop all of them.
describe("worker pocket cards (#1708)", () => {
  const card = (over = {}) => ({ id: "vaults", title: "Coffer", preview: "faces/vaults.json", ...over });
  const PLAIN_WORKER = { ...VALID_CONFIG.executables[3], includes: { chat: false, pocket: true } };
  const POCKET_WORKER = { ...PLAIN_WORKER, pocket: { cards: [card({ faceShown: false })] } };
  // The record a publisher writes, with `pocket` as given (or none) and the worker's includes.
  const record = (pocket, includes = PLAIN_WORKER.includes) => {
    const { path: _path, kind, appVersion, entrypoint } = PLAIN_WORKER;
    return { $v: 1, kind, appVersion, entrypoint, includes, ...(pocket === undefined ? {} : { pocket }) };
  };
  const errorsOf = (m) => {
    const r = validateExecutableManifest(m);
    return r.ok ? [] : r.errors;
  };
  const configErrorsOf = (worker) => {
    const r = validateProductConfig({ ...VALID_CONFIG, executables: [VALID_CONFIG.executables[0], worker] });
    return r.ok ? [] : r.errors;
  };

  test("composeExecutable publishes a worker's pocket.cards", () => {
    const composed = composeExecutable(POCKET_WORKER);
    assert.deepEqual(
      composed.pocket,
      POCKET_WORKER.pocket,
      `>> FAIL: compose pocket-pass-through: the worker record must carry pocket.cards, or hosts answer the add link with "doesn't publish that card"; got ${JSON.stringify(composed)}`,
    );
    assert.deepEqual(errorsOf(composed), [], ">> FAIL: compose pocket-record-valid: the composed record must pass the manifest validator");
  });

  test("composeExecutable leaves a worker without pocket as it was", () => {
    const composed = composeExecutable({ ...PLAIN_WORKER, includes: { chat: true, pocket: false } });
    assert.equal(
      "pocket" in composed,
      false,
      `>> FAIL: compose no-pocket-unchanged: a worker without cards must publish no pocket key; got ${JSON.stringify(composed)}`,
    );
  });

  test("validateProductConfig accepts a worker with a card list", () => {
    assert.deepEqual(configErrorsOf(POCKET_WORKER), [], ">> FAIL: config pocket-accepted: a well-formed card list must pass");
  });

  test("the text-record budget counts the card list", () => {
    const without = Buffer.byteLength(JSON.stringify(composeExecutable(PLAIN_WORKER)), "utf8");
    const report = pessimisticSizePreflight({ ...VALID_CONFIG, executables: [POCKET_WORKER] }, without + 1);
    const worker = report.checks.find((c) => c.key.startsWith("worker."));
    assert.ok(
      worker && !worker.ok && worker.bytes > without,
      `>> FAIL: budget pocket-counted: the worker check must measure the record with its cards (${without} B without); got ${JSON.stringify(worker)}`,
    );
  });

  // [name, pocket, expected error, includes]
  const REJECTED = [
    ["without includes.pocket", { cards: [card()] }, /pocket requires includes.pocket = true/, { chat: true, pocket: false }],
    ["pocket not an object", "cards", /pocket must be an object/],
    ["no cards", {}, /pocket.cards must be a non-empty array/],
    ["card not an object", { cards: ["vaults"] }, /cards\[0\] must be an object/],
    ["missing title", { cards: [card({ title: "" })] }, /title must be a non-empty string/],
    ["title blank", { cards: [card({ title: "   " })] }, /title must not be blank after trimming/],
    ["title over 256 bytes", { cards: [card({ title: "\u00e9".repeat(129) })] }, /title must be at most 256 bytes/],
    ["title bidi override", { cards: [card({ title: "Coffer\u202e" })] }, /title contains a character hosts refuse/],
    ["title control", { cards: [card({ title: "Cof\u0007fer" })] }, /title contains a character hosts refuse/],
    ["title zero-width space", { cards: [card({ title: "Cof\u200bfer" })] }, /title contains a character hosts refuse/],
    ["title BOM at the edge", { cards: [card({ title: "Coffer\ufeff" })] }, /title contains a character hosts refuse/],
    ["title not a string", { cards: [card({ title: 7 })] }, /title must be a non-empty string/],
    ["non-boolean faceShown", { cards: [card({ faceShown: "no" })] }, /faceShown must be a boolean/],
    ["id untrimmed", { cards: [card({ id: " vaults" })] }, /trimmed and NFC/],
    ["id not NFC", { cards: [card({ id: "cafe\u0301" })] }, /trimmed and NFC/],
    ["id over 256 bytes", { cards: [card({ id: "\u00e9".repeat(129) })] }, /at most 256 bytes/],
    ["id zero-width joiner", { cards: [card({ id: "va\u200dults" })] }, /character hosts refuse/],
    ["id no-break space", { cards: [card({ id: "my\u00a0card" })] }, /character hosts refuse/],
    ["id control", { cards: [card({ id: "va\u0007ults" })] }, /character hosts refuse/],
    ["id variation selector", { cards: [card({ id: "va\ufe0fults" })] }, /character hosts refuse/],
    ["id repeated", { cards: [card(), card({ title: "Again" })] }, /repeats an earlier card/],
    ...["/faces/vaults.json", "https://example.com/face.json", "../face.json", "faces//vaults.json", "./faces/vaults.json", "faces\\vaults.json"].map(
      (preview) => [`preview ${JSON.stringify(preview)}`, { cards: [card({ preview })] }, /preview must be a relative path inside the worker archive/],
    ),
  ];
  for (const [name, pocket, expected, includes] of REJECTED) {
    test(`rejects a card list a host would drop: ${name}`, () => {
      const errs = errorsOf(record(pocket, includes));
      assert.ok(errs.some((e) => expected.test(e)), `>> FAIL: validate pocket ${name}: expected ${expected}; errors: ${errs.join("; ")}`);
    });
  }

  test("accepts an id with an inner space and accented letters", () => {
    assert.deepEqual(errorsOf(record({ cards: [card({ id: "Ma carte \u00e9t\u00e9" })] })), [], ">> FAIL: validate pocket-id plain-space-and-letters: hosts accept these");
  });

  test("unknown card fields: refused in the author's config, tolerated in a record read back", () => {
    const typo = { cards: [card({ faceshown: true })], extra: 1 };
    const configErrs = configErrorsOf({ ...PLAIN_WORKER, pocket: typo });
    assert.ok(
      configErrs.some((e) => /contains unknown field 'faceshown'/.test(e)) && configErrs.some((e) => /pocket contains unknown field 'extra'/.test(e)),
      `>> FAIL: config pocket-unknown-field: a typo'd card field must not deploy green and be ignored by hosts (#1487); errors: ${configErrs.join("; ")}`,
    );
    assert.deepEqual(
      errorsOf(record(typo)),
      [],
      ">> FAIL: read pocket-unknown-field-tolerated: a reader must accept a card field a newer publisher added, as for icon formats and grants",
    );
  });

  test("checkProductConfigFilesExist flags a preview missing from the worker directory", async () => {
    const config = { ...VALID_CONFIG, executables: [VALID_CONFIG.executables[0], POCKET_WORKER] };
    const dir = await mkTmp("pcfg-pocket-");
    await seedFiles(dir, { execs: ["dist/app", "dist/worker"] });
    const missing = await checkProductConfigFilesExist(config, dir);
    assert.ok(
      missing.length === 1 && missing[0].includes('card "vaults" preview "faces/vaults.json" not found'),
      `>> FAIL: preflight pocket-preview-missing: the add sheet reads the preview from the worker archive; errors: ${missing.join("; ")}`,
    );
    await fs.mkdir(path.join(dir, "dist/worker/faces"), { recursive: true });
    await fs.writeFile(path.join(dir, "dist/worker/faces/vaults.json"), "{}");
    assert.deepEqual(await checkProductConfigFilesExist(config, dir), [], ">> FAIL: preflight pocket-preview-present: an existing preview passes");
  });

  test("checkProductConfigFilesExist wants a directory for a worker with cards", async () => {
    const config = { ...VALID_CONFIG, executables: [VALID_CONFIG.executables[0], { ...POCKET_WORKER, path: "./dist/worker.js" }] };
    const dir = await mkTmp("pcfg-pocket-file-");
    await seedFiles(dir, { execs: ["dist/app"] });
    await fs.writeFile(path.join(dir, "dist/worker.js"), "");
    const errs = await checkProductConfigFilesExist(config, dir);
    assert.ok(
      errs.length === 1 && errs[0].includes("must be a directory for Pocket cards"),
      `>> FAIL: preflight pocket-worker-file: a single-file worker has no archive to hold a preview; errors: ${errs.join("; ")}`,
    );
  });

  test("a title the host trims and normalizes is accepted, as is one with a joiner", () => {
    for (const title of ["  Coffer  ", "cafe\u0301", "\u{1F468}\u200d\u{1F469}", "\u00e9".repeat(128)]) {
      assert.deepEqual(errorsOf(record({ cards: [card({ title })] })), [], `>> FAIL: validate pocket-title ${JSON.stringify(title)}: hosts trim, NFC and accept it`);
    }
  });

  test("tolerant reader accepts faceShown null, pocket null and an empty card list; config does not", () => {
    for (const [name, pocket] of [
      ["faceShown null", { cards: [card({ faceShown: null })] }],
      ["pocket null", null],
      ["empty cards", { cards: [] }],
    ]) {
      assert.deepEqual(errorsOf(record(pocket)), [], `>> FAIL: read pocket-${name}: hosts read it as no cards / absent`);
      if (name !== "faceShown null") assert.deepEqual(errorsOf(record(pocket, { chat: true, pocket: false })), [], `>> FAIL: read pocket-${name}-no-ceiling: nothing to gate`);
      assert.ok(configErrorsOf({ ...PLAIN_WORKER, pocket }).length > 0, `>> FAIL: config pocket-${name}: the author's config stays strict`);
    }
  });

  test("config refuses an empty card list", () => {
    assert.ok(configErrorsOf({ ...PLAIN_WORKER, pocket: { cards: [] } }).some((e) => /pocket.cards must be a non-empty array/.test(e)));
  });

  test("a preview path may contain ':' (an archive path, never a URL)", () => {
    assert.deepEqual(errorsOf(record({ cards: [card({ preview: "faces/v1:dark.json" })] })), [], ">> FAIL: validate preview-colon: hosts read it as an archive path");
  });

  test("worker entrypoint uses the archive path rule", () => {
    for (const entrypoint of ["./index.js", "a//b.js", "a/./b.js", "a\\b.js"]) {
      const errs = configErrorsOf({ ...PLAIN_WORKER, entrypoint });
      assert.ok(errs.some((e) => /entrypoint must be a relative path with no empty/.test(e)), `>> FAIL: entrypoint ${JSON.stringify(entrypoint)}: ${errs.join("; ")}`);
    }
    assert.deepEqual(configErrorsOf({ ...PLAIN_WORKER, entrypoint: "dist/index.js" }), []);
  });

  const withPreviews = async (name, previews, setup) => {
    const config = { ...VALID_CONFIG, executables: [VALID_CONFIG.executables[0], { ...PLAIN_WORKER, pocket: { cards: previews.map((preview, i) => card({ id: `c${i}`, preview })) } }] };
    const dir = await mkTmp(name);
    await seedFiles(dir, { execs: ["dist/app", "dist/worker"] });
    const worker = path.join(dir, "dist/worker");
    await fs.mkdir(path.join(worker, "faces"), { recursive: true });
    await setup(worker);
    return checkProductConfigFilesExist(config, dir);
  };

  test("preflight refuses a symlinked preview and a preview behind a symlinked directory", async () => {
    const errs = await withPreviews("pcfg-pocket-link-", ["faces/link.json", "linked/real.json"], async (worker) => {
      await fs.writeFile(path.join(worker, "real.json"), "{}");
      await fs.symlink(path.join(worker, "real.json"), path.join(worker, "faces/link.json"));
      await fs.mkdir(path.join(worker, "elsewhere"));
      await fs.writeFile(path.join(worker, "elsewhere/real.json"), "{}");
      await fs.symlink(path.join(worker, "elsewhere"), path.join(worker, "linked"));
    });
    assert.equal(errs.length, 2, `>> FAIL: preflight pocket-symlink: the archive leaves symlinks out; errors: ${errs.join("; ")}`);
    assert.ok(errs.every((e) => e.includes("is a symlink")), errs.join("; "));
  });

  test("preflight refuses a preview whose case differs from the file on disk", async () => {
    const errs = await withPreviews("pcfg-pocket-case-", ["faces/Vaults.json", "Faces/vaults.json"], async (worker) => {
      await fs.writeFile(path.join(worker, "faces/vaults.json"), "{}");
    });
    assert.equal(errs.length, 2, `>> FAIL: preflight pocket-case: hosts look the path up with exact case; errors: ${errs.join("; ")}`);
    assert.ok(errs.every((e) => e.includes("differs in case")), errs.join("; "));
  });

  test("preflight reports preview problems in card order", async () => {
    const errs = await withPreviews("pcfg-pocket-order-", ["faces/a.json", "faces/b.json", "faces/c.json"], async (worker) => {
      await fs.writeFile(path.join(worker, "faces/b.json"), "{}");
    });
    assert.equal(errs.length, 2);
    assert.ok(errs[0].includes('card "c0"') && errs[1].includes('card "c2"'), `>> FAIL: preflight pocket-order: ${errs.join("; ")}`);
  });
});
