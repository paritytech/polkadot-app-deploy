import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { decAnyMetadata } from "@polkadot-api/substrate-bindings";
import { DEV_PHRASE } from "@polkadot-labs/hdkd-helpers";
import * as verifiable from "verifiablejs/nodejs";
import { bulletinSelection, deploy, longTermStorageClaimSettings, setBulletinEndpoints, setBulletinStack, __selectStorageProviderModeForTest } from "../dist/deploy.js";
import { readShippedStack } from "../dist/stacks.js";
import { startFakeChain, withChainEndpoint } from "./helpers/fake-chain.js";
import { createCliTestEnv, withIsolatedHome, writeLocalStack } from "./helpers/isolated-home.js";

const claim = await import("../dist/personhood/long-term-storage.js");
const { personRingVrfEntropyBytes } = await import("../dist/personhood/person-ring-vrf-entropy.js");
const { bytesToHex } = await import("../dist/personhood/encoding.js");
const { publishManifest } = await import("../dist/manifest/publish.js");
const { classifyErrorKind, withSpan, __setSentryForTest, __setDeployRootSpanForTest, ERROR_KIND_CATEGORY } = await import("../dist/telemetry.js");
const { NonRetryableError } = await import("../dist/errors.js");
const { buildCliFlagsSummary } = await import("../dist/bug-report.js");

const PASEO_NEXT_V2_PEOPLE = zlib.gunzipSync(fs.readFileSync("test/fixtures/people-paseo-next-v2-metadata-v16.scale.gz"));
const POLKADOT_TEST_PEOPLE = zlib.gunzipSync(fs.readFileSync("test/fixtures/people-polkadot-test-metadata-v16.scale.gz"));
const ACCOUNT = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const PERSON_RING_VRF_ENTROPY = `0x${"5e".repeat(32)}`;
const PERSON_RING_VRF_ENTROPY_BYTES = new Uint8Array(32).fill(0x5e);
const CLAIMANT = { stack: readShippedStack("paseo-next-v2"), personRingVrfEntropy: PERSON_RING_VRF_ENTROPY_BYTES, collection: "lite" };
const OTHER_GENESIS = `0x${"ee".repeat(32)}`;
const PROOF = new Uint8Array(785).fill(7);
const CALL = new Uint8Array([63, 12, 1, 2, 3]);
const PEOPLE_IDENTIFIER = `0x${"a1".repeat(32)}`;
const LITE_PEOPLE_IDENTIFIER = `0x${"b2".repeat(32)}`;
const PERIOD = { index: 1481, durationSeconds: 1_209_600 };
const PASEO_NEXT_V2_PEOPLE_HEX = bytesToHex(PASEO_NEXT_V2_PEOPLE);
const PASEO = new TextEncoder().encode("paseo");
const INCLUDED = { [LITE_PEOPLE_IDENTIFIER]: { type: "Included", value: { ring_index: 53 } } };
const PERSON = { collection: "LitePeople", entropy: new Uint8Array(32).fill(1), memberKey: new Uint8Array(32).fill(9) };
const PASEO_CONTEXTS_1481 = {
  notification_context_for: "0x37c4fe84ea9967632b75748a7c378506e8092426bf9c704ef696e3ce823bc975",
  stmt_store_slot_context_for: "0x5881294c4d2d908c1a801ddb34a37c88f03597cb83128367af43c0d14b4ed8b4",
};

function pipelineOf(metadata, version) {
  const extrinsic = decAnyMetadata(metadata).metadata.value.extrinsic;
  const [, indexes] = extrinsic.signedExtensionsByVersion.find(([candidate]) => candidate === version);
  return indexes.map((index) => extrinsic.signedExtensions[index].identifier);
}

function standardExtensions(metadata) {
  return Object.fromEntries(
    pipelineOf(metadata, 0).map((identifier, position) => [
      identifier,
      { value: new Uint8Array([0xa0 + position]), additionalSigned: new Uint8Array([0xb0 + position]) },
    ]),
  );
}

function contextView(contexts, name) {
  return async (period, seq) => {
    assert.deepEqual([period, seq], [1481, 0], ">> FAIL: context-check: the check reads the context of the claim period");
    return contexts[name];
  };
}

function peopleApi({
  positions = {},
  spent = new Set(),
  claimsPerPeriod = 3,
  transactions = [],
  owners = { 51: [PEOPLE_IDENTIFIER], 62: [LITE_PEOPLE_IDENTIFIER] },
  contexts = PASEO_CONTEXTS_1481,
  papiExtensions = "all",
} = {}) {
  return {
    constants: { Resources: { LongTermStoragePeriodDuration: async () => 1_209_600 } },
    view: {
      Resources: {
        get_long_term_storage_claims_per_period: async () => claimsPerPeriod,
        notification_context_for: contextView(contexts, "notification_context_for"),
        stmt_store_slot_context_for: contextView(contexts, "stmt_store_slot_context_for"),
      },
    },
    query: {
      Timestamp: { Now: { getValue: async () => 1_481n * 1_209_600_000n + 5_000n } },
      NetworkSuffix: { NetworkSuffix: { getValue: async () => new TextEncoder().encode("paseo") } },
      Members: {
        IdentifiersOf: {
          getValue: async (owner) => {
            assert.equal(owner.type, "External");
            assert.equal(owner.value.interior.value.type, "PalletInstance");
            return owners[owner.value.interior.value.value];
          },
        },
        Members: { getValue: async (identifier, memberKey) => positions[`${identifier} ${memberKey}`] ?? positions[identifier] },
        Collections: { getValue: async () => ({ ring_size: { type: "R2e9" } }) },
        Root: { getValue: async () => ({ revision: 7 }) },
        RingKeysStatus: { getValue: async () => ({ total: 3, included: 2 }) },
        RingKeys: { getValue: async (_identifier, _ring, page) => (page === 0 ? [5, 9, 6].map((byte) => bytesToHex(new Uint8Array(32).fill(byte))) : []) },
      },
      Resources: {
        SpentLongTermStorageAliases: {
          getValue: async (_period, alias) => (spent.has(alias) ? null : undefined),
          getValues(keys) {
            return Promise.all(keys.map(([period, alias]) => this.getValue(period, alias)));
          },
        },
      },
    },
    tx: {
      Resources: {
        claim_long_term_storage: (args) => {
          transactions.push(args);
          return { create: async (creator, options) => creator(claimTransactionPayload(papiExtensions), options, {}, false) };
        },
      },
    },
  };
}

function claimTransactionPayload(papiExtensions = "all") {
  // The capture now reads the pipeline that contains AsResources (version 1 on
  // paseo-next-v2), so the fake payload must carry an entry for every
  // identifier of that pipeline — an empty list would fail the capture's
  // missing-extension check before the claim is built.
  const extrinsic = decAnyMetadata(PASEO_NEXT_V2_PEOPLE).metadata.value.extrinsic;
  const [, indexes] = extrinsic.signedExtensionsByVersion.find(([version]) => version === 1);
  // "none": the payload papi hands the creator, where the enhancers produce
  // each extension they can and leave the rest out.
  const extensions = papiExtensions === "none" ? [] : indexes.map((index, position) => ({
    id: extrinsic.signedExtensions[index].identifier,
    extra: `0x${(0xa0 + position).toString(16).padStart(2, "0")}`,
    additionalSigned: "0x",
  }));
  return {
    version: 1,
    signer: null,
    callData: bytesToHex(CALL),
    extensions,
    txExtVersion: null,
    context: {
      metadata: PASEO_NEXT_V2_PEOPLE_HEX,
      token: null,
      bestBlockHeight: 0,
      bestBlockHash: `0x${"00".repeat(32)}`,
      genesisHash: `0x${"00".repeat(32)}`,
    },
  };
}

const aliasOfContext = (_entropy, context) => context;

async function recordedAttributes(run) {
  const attributes = new Map();
  __setDeployRootSpanForTest({ setAttribute: (key, value) => attributes.set(key, value) });
  try {
    await run();
  } finally {
    __setDeployRootSpanForTest(null);
  }
  return attributes;
}

function claimClient(api, outcomes = [], submitted = []) {
  return {
    getUnsafeApi: () => api,
    getFinalizedBlock: async () => ({ hash: "0xf1", number: 1 }),
    getMetadata: async () => PASEO_NEXT_V2_PEOPLE,
    submitAndWatch: (bytes) => ({
      subscribe: ({ next }) => {
        submitted.push(bytes);
        const outcome = outcomes.shift();
        next({ type: "finalized", ok: true, events: [{ type: "Resources", value: { type: outcome } }], block: { hash: `0xb${submitted.length}` } });
        return { unsubscribe() {} };
      },
    }),
  };
}

const haltedClient = () => ({ ...claimClient(peopleApi()), getFinalizedBlock: async () => { throw new Error("WS halted"); } });

const checkClaimant = (client, lines = []) => claim.claimantCheck({ client, person: PERSON, log: (line) => lines.push(line) });

const claimWith = (client, overrides = {}) =>
  claim.claimLongTermStorage({
    client,
    account: ACCOUNT,
    person: PERSON,
    log: () => {},
    buildRingProof: async ({ context }) => ({ proof: PROOF, alias: context }),
    aliasInContext: aliasOfContext,
    validateProof: () => new Uint8Array(32),
    aliasWait: { timeoutMs: 20, pollMs: 5 },
    ...overrides,
  });

describe("long-term storage claim: keys and context", () => {
  test("PERSON_RING_VRF_ENTROPY: entropy of registered member key (dev phrase vector)", () => {
    const devPhraseLiteKeyEntropy = "0x0c1166e7047bf0cbe529949e50685b2a7a636a40087cedad1dea28c431c67a6a";
    const devPhraseLiteMemberKey = "0x9dc979d9e8d3861c55fc7a0a15b439b5f22b619dd3b2e76a62a78156b79273ea";
    const key = claim.personKeyFromEntropy(personRingVrfEntropyBytes(devPhraseLiteKeyEntropy), "lite");
    assert.equal(bytesToHex(key.memberKey), devPhraseLiteMemberKey,
      ">> FAIL: person-entropy: the entropy that host-rust-core derives for the dev phrase (peopl.dot, index 1) must give the member key that it registers");
  });

  test("the claim context matches the host-rust-core vector and changes with every input", () => {
    const context = claim.longTermStorageContext(PASEO, 100, 3);
    assert.equal(
      bytesToHex(context),
      "0x1b3fbe4dd813ea1e349878c9228c6823db8345207690ca4df656acb7fee81bd1",
      ">> FAIL: claim-context: the runtime would verify the proof against a different context",
    );
    for (const other of [
      claim.longTermStorageContext(PASEO, 100, 4),
      claim.longTermStorageContext(PASEO, 101, 3),
      claim.longTermStorageContext(new TextEncoder().encode("polkadot"), 100, 3),
    ]) {
      assert.notEqual(bytesToHex(other), bytesToHex(context), ">> FAIL: claim-context: an input does not reach the context");
    }
  });

  test("personhood product: the product name of the claim contexts with the network suffix", () => {
    assert.equal(claim.personhoodProduct(PASEO), "peopl.paseo");
    assert.equal(claim.personhoodProduct(new TextEncoder().encode("testnet")), "peopl.testnet",
      ">> FAIL: personhood product: a key derived for a network must use the product id of the contexts that the chain checks");
  });

  test("collection value: full person in People, lite person in LitePeople", () => {
    for (const [value, collection] of [["full", "People"], ["lite", "LitePeople"]]) {
      const key = claim.personKeyFromEntropy(PERSON_RING_VRF_ENTROPY_BYTES, value);
      assert.equal(key.collection, collection,
        `>> FAIL: collection: the claim states the collection next to the proof, so ${value} must look up and claim in ${collection}`);
      assert.equal(bytesToHex(key.memberKey), bytesToHex(verifiable.member_from_entropy(PERSON_RING_VRF_ENTROPY_BYTES)));
      assert.equal(bytesToHex(key.entropy), PERSON_RING_VRF_ENTROPY);
    }
  });

  test("person ring-VRF entropy text: 32 bytes of hex, with or without 0x", () => {
    const hex = PERSON_RING_VRF_ENTROPY.slice(2);
    assert.equal(bytesToHex(personRingVrfEntropyBytes(PERSON_RING_VRF_ENTROPY)), PERSON_RING_VRF_ENTROPY);
    assert.equal(bytesToHex(personRingVrfEntropyBytes(` ${hex.toUpperCase()}\n`)), PERSON_RING_VRF_ENTROPY,
      ">> FAIL: person-entropy: a value pasted into a secret store can end with a newline");
    for (const malformed of [hex.slice(2), `${PERSON_RING_VRF_ENTROPY}5e`, "zz".repeat(32), DEV_PHRASE]) {
      assert.throws(() => personRingVrfEntropyBytes(malformed), (error) => error instanceof NonRetryableError && !error.message.includes(malformed),
        ">> FAIL: person-entropy: a malformed value is a permanent error, and its text must stay out of the logs");
    }
  });

});

describe("long-term storage claim: deploy settings", () => {
  const INJECTED_SIGNER = { signer: {}, signerAddress: ACCOUNT };
  const settings = (options) => longTermStorageClaimSettings({ claimLongTermStorage: "lite", ...options });

  test("the flag is off unless requested", () => {
    assert.equal(longTermStorageClaimSettings({ mnemonic: DEV_PHRASE, personRingVrfEntropy: PERSON_RING_VRF_ENTROPY }), null);
  });

  const OWN_SIGNERS = [{ mnemonic: DEV_PHRASE }, INJECTED_SIGNER];

  test("person key: PERSON_RING_VRF_ENTROPY and the collection of the flag, for every own signer", () => {
    for (const signerOptions of OWN_SIGNERS) {
      for (const collection of ["full", "lite"]) {
        const claimSettings = settings({ claimLongTermStorage: collection, personRingVrfEntropy: PERSON_RING_VRF_ENTROPY, ...signerOptions });
        assert.deepEqual(claimSettings.personRingVrfEntropy, PERSON_RING_VRF_ENTROPY_BYTES);
        assert.equal(claimSettings.collection, collection);
      }
    }
  });

  test("flag value other than full or lite: permanent error, value not in the message", () => {
    for (const value of ["", "LITE", "both", PERSON_RING_VRF_ENTROPY]) {
      assert.throws(() => settings({ claimLongTermStorage: value, mnemonic: DEV_PHRASE, personRingVrfEntropy: PERSON_RING_VRF_ENTROPY }),
        (error) => error instanceof NonRetryableError && /full or lite/.test(error.message) && (value === "" || !error.message.includes(value)),
        ">> FAIL: collection: a wrong collection cannot succeed on a retry, and a secret typed after the flag by mistake must not reach the logs");
    }
  });

  test("missing PERSON_RING_VRF_ENTROPY: permanent error, for every own signer", () => {
    for (const signerOptions of OWN_SIGNERS) {
      assert.throws(() => settings(signerOptions), (error) => error instanceof NonRetryableError && /PERSON_RING_VRF_ENTROPY/.test(error.message),
        ">> FAIL: settings: the deploy mnemonic only signs; a person key derived from it would require the person's recovery phrase in CI");
    }
  });

  test("missing own signer: permanent error", () => {
    assert.throws(() => settings({ personRingVrfEntropy: PERSON_RING_VRF_ENTROPY }),
      (error) => error instanceof NonRetryableError && /requires --mnemonic/.test(error.message),
      ">> FAIL: no-pool: without --mnemonic a shared pool account or the login session signs the uploads, and a claim for it spends the person's slot on an account that other people use");
  });

  test("login session signer without a mnemonic: permanent error", () => {
    const sessionSigner = { ...INJECTED_SIGNER, sessionSigner: true };
    assert.equal(__selectStorageProviderModeForTest(sessionSigner), "pool");
    assert.throws(() => settings({ personRingVrfEntropy: PERSON_RING_VRF_ENTROPY, ...sessionSigner }),
      (error) => error instanceof NonRetryableError && /requires --mnemonic/.test(error.message),
      ">> FAIL: no-pool: a login session signer does not sign the uploads, a pool account does, so the flag would be accepted and claim nothing");
  });

  test("login session signer next to a mnemonic: the mnemonic account claims", () => {
    const options = { mnemonic: DEV_PHRASE, personRingVrfEntropy: PERSON_RING_VRF_ENTROPY, ...INJECTED_SIGNER, sessionSigner: true };
    assert.equal(__selectStorageProviderModeForTest(options), "direct");
    assert.equal(settings(options).collection, "lite");
  });

  test("--suri: permanent error that names --mnemonic, also next to a mnemonic", () => {
    for (const signerOptions of [{ suri: "//Bob" }, { suri: "//Bob", mnemonic: DEV_PHRASE }]) {
      assert.throws(() => settings({ personRingVrfEntropy: PERSON_RING_VRF_ENTROPY, ...signerOptions }),
        (error) => error instanceof NonRetryableError && /cannot be combined with --suri/.test(error.message) && /--mnemonic/.test(error.message),
        ">> FAIL: no-suri: the manifest phase of a deploy with --suri stores from a pool account, so a claim for the --suri account does not cover the whole run");
    }
  });

  test("storageSigner: permanent error", () => {
    assert.throws(() => settings({ mnemonic: DEV_PHRASE, personRingVrfEntropy: PERSON_RING_VRF_ENTROPY, storageSigner: {}, storageSignerAddress: ACCOUNT }), NonRetryableError,
      ">> FAIL: no-pool: a storageSigner account falls back to the pool when its authorization is missing, so the flag would claim nothing");
  });

  test("malformed PERSON_RING_VRF_ENTROPY: permanent error", () => {
    assert.throws(() => settings({ mnemonic: DEV_PHRASE, personRingVrfEntropy: "not-hex" }), NonRetryableError);
  });

  test("storage provider per accepted signer: own account", () => {
    for (const [signerOptions, mode] of [[{ mnemonic: DEV_PHRASE }, "direct"], [INJECTED_SIGNER, "signer"]]) {
      assert.equal(__selectStorageProviderModeForTest(signerOptions), mode,
        ">> FAIL: no-pool: only the direct and the signer provider claim; the pool provider stores from a shared account");
    }
  });

  test("deploy() without own signer: permanent error before any connection", async () => {
    await assert.rejects(deploy(new Uint8Array([1]), "example.dot", { claimLongTermStorage: "lite", personRingVrfEntropy: PERSON_RING_VRF_ENTROPY }), NonRetryableError,
      ">> FAIL: no-pool: the run must stop instead of an upload from a pool account");
  });

  test("CLI: --claim-long-term-storage followed by another flag: exit code 78 before any connection", () => {
    withIsolatedHome((home) => {
      const site = path.join(home, "site");
      fs.mkdirSync(site);
      fs.writeFileSync(path.join(site, "index.html"), "<h1>claim</h1>");
      const env = createCliTestEnv(home, { MNEMONIC: DEV_PHRASE, PERSON_RING_VRF_ENTROPY });
      const result = spawnSync(process.execPath, ["bin/polkadot-app-deploy", site, "example.dot", "--claim-long-term-storage", "--rpc", "ws://127.0.0.1:9"],
        { encoding: "utf8", env, timeout: 60_000 });
      assert.equal(result.status, 78,
        `>> FAIL: claim CLI: --rpc must not be read as the collection, and a run without full or lite must stop before it connects (status ${result.status}): ${result.stderr.slice(-300)}`);
      assert.match(result.stderr, /--claim-long-term-storage takes full or lite/);
    });
  });

  test("claimant check: in the deploy span, before the Bulletin connection and the DotNS preflight", () => {
    const source = fs.readFileSync("src/deploy.ts", "utf8");
    assert.match(source, /if \(longTermStorageClaim\) await longTermStorageClaimantCheck\(longTermStorageClaim\);\s*let provider: ProviderResult \| undefined;/,
      ">> FAIL: claimant check: a wrong entropy or collection would show only when a claim is due, possibly weeks after the first run");
  });

  test("bug report flag list: --claim-long-term-storage without its value", () => {
    assert.match(buildCliFlagsSummary({ claimLongTermStorage: "lite" }), /--claim-long-term-storage <set>/);
    assert.doesNotMatch(buildCliFlagsSummary({ claimLongTermStorage: PERSON_RING_VRF_ENTROPY }), /5e5e/,
      ">> FAIL: bug report: a value typed after the flag by mistake, for example the entropy, must not leave the machine");
  });
});

describe("long-term storage claim: claimant check at the start of a run", () => {
  test("listed key: the run continues, also when the key waits for a ring", async () => {
    for (const position of [{ type: "Included", value: { ring_index: 53 } }, { type: "Onboarding", value: {} }]) {
      const lines = [];
      await checkClaimant(claimClient(peopleApi({ positions: { [LITE_PEOPLE_IDENTIFIER]: position } })), lines);
      assert.ok(lines.some((line) => line.includes(`is listed (${position.type})`)),
        ">> FAIL: claimant check: a key that waits for a ring must not stop a run whose storage account still has an authorization");
    }
  });

  test("unlisted key or unsupported runtime: permanent error before any upload", async () => {
    await assert.rejects(checkClaimant(claimClient(peopleApi())), (error) => error.kind === "NotAPerson",
      ">> FAIL: claimant check: a wrong entropy or collection must stop the first run, not a run weeks later when the authorization expires");
    const drifted = peopleApi({ positions: INCLUDED, contexts: { ...PASEO_CONTEXTS_1481, notification_context_for: `0x${"11".repeat(32)}` } });
    await assert.rejects(checkClaimant(claimClient(drifted)), (error) => error.kind === "Unsupported",
      ">> FAIL: claimant check: a runtime whose context derivation differs can never accept a claim");
  });

  test("People chain read failure: the run continues with a note", async () => {
    const lines = [];
    await checkClaimant(haltedClient(), lines);
    assert.ok(lines.some((line) => /Claim check incomplete.*WS halted/.test(line)),
      ">> FAIL: claimant check: a People chain outage must not stop a run whose storage account still has an authorization");
  });

  test("People chain without an answer: the run continues after the time limit", async () => {
    const lines = [];
    const silent = { ...claimClient(peopleApi()), getFinalizedBlock: () => new Promise(() => {}) };
    await claim.claimantCheck({ client: silent, person: PERSON, log: (line) => lines.push(line), timeoutMs: 20 });
    assert.ok(lines.some((line) => /Claim check incomplete.*timed out after 20ms/.test(line)),
      ">> FAIL: claimant check: papi retries an unreachable endpoint without end, so a check without a time limit would block every run during an outage");
  });

  test("People chain that does not connect: the run continues with a note", async () => {
    const lines = [];
    const connect = async () => { throw new Error("People at ws://127.0.0.1:1 did not report its genesis hash within 15000ms"); };
    const attributes = await recordedAttributes(() => claim.claimantCheckOnPeopleChain(CLAIMANT, (line) => lines.push(line), connect));
    assert.ok(lines.some((line) => /Claim check incomplete.*did not report its genesis hash/.test(line)),
      ">> FAIL: claimant check: a People chain outage must not stop a run whose storage account still has an authorization");
    assert.strictEqual(attributes.get("deploy.claim.check"), "unknown");
  });

  test("People chain of another network: permanent error with the stack's own message", async () => {
    const other = await startFakeChain(OTHER_GENESIS);
    try {
      const claimant = { ...CLAIMANT, stack: withChainEndpoint(CLAIMANT.stack, "People", other.url) };
      await assert.rejects(claim.claimantCheckOnPeopleChain(claimant, () => {}),
        (error) => error instanceof NonRetryableError && error.message.startsWith(`People at ${other.url} has genesis hash ${OTHER_GENESIS}`),
        ">> FAIL: claimant check: a claim on a chain that the stack does not describe would spend the person's claim on another network");
    } finally {
      await other.close();
    }
  });
});

describe("long-term storage claim: telemetry", () => {
  test("collection of the flag: recorded before the People chain connection", async () => {
    const connect = async () => { throw new NonRetryableError("no People chain"); };
    const attributes = await recordedAttributes(() => assert.rejects(
      claim.claimantCheckOnPeopleChain({ ...CLAIMANT, collection: "full" }, () => {}, connect), NonRetryableError));
    assert.strictEqual(attributes.get("deploy.claim.collection"), "full",
      ">> FAIL: claim telemetry: every run with the flag must show which collection it claims in, also a run that stops before the chain answers");
  });

  test("check outcome: member, or unknown when the People chain does not answer", async () => {
    const member = await recordedAttributes(() => checkClaimant(claimClient(peopleApi({ positions: INCLUDED }))));
    assert.strictEqual(member.get("deploy.claim.check"), "member");
    const unknown = await recordedAttributes(() => checkClaimant(haltedClient()));
    assert.strictEqual(unknown.get("deploy.claim.check"), "unknown",
      ">> FAIL: claim telemetry: a run that continued without the check must be told apart from a run whose key the check found");
  });

  test("claim transactions and the counter of the authorization: numbers, also after a failed allocation", async () => {
    const withOutcomes = (outcomes) => claimWith(claimClient(peopleApi({ positions: INCLUDED }), outcomes));
    const success = await recordedAttributes(() => withOutcomes(["LongTermStorageAllocationFailed", "LongTermStorageClaimed"]));
    assert.strictEqual(success.get("deploy.claim.submissions"), 2,
      ">> FAIL: claim telemetry: the number of claim transactions shows how many counters a run used; a text value cannot be summed");
    assert.strictEqual(success.get("deploy.claim.counter"), 1);
    const failure = await recordedAttributes(() => assert.rejects(
      withOutcomes(["LongTermStorageAllocationFailed", "LongTermStorageAllocationFailed", "LongTermStorageAllocationFailed"]),
      (error) => error.kind === "AllocationFailed",
    ));
    assert.strictEqual(failure.get("deploy.claim.submissions"), 3,
      ">> FAIL: claim telemetry: a run that used all counters without an authorization must still show its claim transactions");
    assert.equal(failure.has("deploy.claim.counter"), false);
  });

  test("authorization wait: milliseconds from the finalized claim to the authorization on Bulletin", () => {
    const source = fs.readFileSync("src/deploy.ts", "utf8");
    assert.match(source, /const waitStart = Date\.now\(\);\s*const poll = await pollUntilBulletinAuthorized\([\s\S]{0,400}?\);\s*setDeployAttribute\("deploy\.claim\.authorization_wait_ms", Date\.now\(\) - waitStart\);/,
      ">> FAIL: claim telemetry: the XCM delay between the claim and the authorization must be recorded as a number of milliseconds");
  });
});

describe("long-term storage claim: failures", () => {
  const failure = (kind, message = "cause") => claim.claimFailure(`Long-term storage claim for ${ACCOUNT}`, new claim.LongTermStorageClaimError(message, kind));
  const categoryOf = (kind) => ERROR_KIND_CATEGORY[failure(kind).deployErrorKind];

  test("error category per failure kind: user, environment, internal", () => {
    for (const kind of ["NotAPerson", "NotInRing", "ClaimsExhausted"]) {
      assert.equal(categoryOf(kind), "user", `>> FAIL: category: ${kind} is the signer's state, so it must not count against the tool or the network`);
    }
    for (const kind of ["Unsupported", "Rejected", "Unconfirmed", "AllocationFailed", "AuthorizationPending"]) {
      assert.equal(categoryOf(kind), "environment", `>> FAIL: category: ${kind} is a chain-side failure; as a user error it stays out of the health dashboards`);
    }
    assert.equal(categoryOf("Client"), "internal", ">> FAIL: category: a proof that the tool built wrong is a tool fault");
  });

  test("exit code class per failure kind: permanent or retryable", () => {
    for (const kind of ["NotAPerson", "Unsupported", "Client"]) {
      assert.ok(failure(kind) instanceof NonRetryableError, `>> FAIL: exit-code: ${kind} cannot succeed on a retry, so the exit code must be 78`);
    }
    for (const kind of ["NotInRing", "ClaimsExhausted", "Rejected", "Unconfirmed", "AllocationFailed", "AuthorizationPending"]) {
      assert.ok(!(failure(kind) instanceof NonRetryableError), `>> FAIL: exit-code: ${kind} can succeed later, so the exit code must be 1`);
    }
  });

  test("failure message: subject and cause", () => {
    const error = failure("ClaimsExhausted", "all 3 claims are spent");
    assert.equal(error.message, `Long-term storage claim for ${ACCOUNT} failed: all 3 claims are spent`);
    assert.equal(error.cause.kind, "ClaimsExhausted");
  });

  test("failure of another origin: retryable, without claim kind", () => {
    const error = claim.claimFailure(`Long-term storage claim for ${ACCOUNT}`, new Error("WS halted"));
    assert.ok(!(error instanceof NonRetryableError));
    assert.equal(error.deployErrorKind, undefined, ">> FAIL: kind: the classification of a connection error must come from its message");
    assert.match(error.message, /failed: WS halted$/);
  });

  test("permanent failure of another origin: unchanged", () => {
    const mismatch = new NonRetryableError("People at ws://127.0.0.1:1 has genesis hash 0xee, but stack paseo-next-v2 expects 0xaa");
    assert.equal(claim.claimFailure(`Long-term storage claim for ${ACCOUNT}`, mismatch), mismatch,
      ">> FAIL: exit-code: a chain that the stack does not describe cannot succeed on a retry, and its message already names the chain and the stack");
  });

  test("telemetry kind from error type for DotNS-like wording", async () => {
    const span = { attrs: new Map(), setAttribute(key, value) { this.attrs.set(key, value); }, setStatus() {} };
    const wording = "the ring that proves personhood is not built yet";
    assert.equal(classifyErrorKind(wording), "naming.pop_required", ">> FAIL: fixture: the wording must match a DotNS rule");
    const previous = __setSentryForTest({ startSpan: async (_options, run) => run(span) });
    try {
      await assert.rejects(withSpan("test", "claim failure", {}, async () => {
        throw failure("NotInRing", wording);
      }));
    } finally {
      __setSentryForTest(previous);
    }
    assert.equal(span.attrs.get("deploy.error_kind"), "storage.claim_ineligible",
      ">> FAIL: kind: a claim failure that mentions personhood must not count as a DotNS naming failure");
  });
});

describe("long-term storage claim: transaction layout", () => {
  for (const [network, metadata, tail] of [
    ["paseo-next-v2", PASEO_NEXT_V2_PEOPLE, "HonourAuth"],
    ["polkadot-test", POLKADOT_TEST_PEOPLE, "AuthorizeCall"],
  ]) {
    test(`${network}: the claim uses the pipeline that carries AsResources`, () => {
      const { pipeline } = claim.readPeopleRuntime(metadata);
      const order = pipeline.entries.map((entry) => entry.identifier);
      assert.ok(!pipelineOf(metadata, 0).includes("AsResources"), ">> FAIL: fixture: pipeline 0 is expected to lack AsResources");
      assert.equal(pipeline.version, 1, ">> FAIL: pipeline: a claim in a pipeline without AsResources is rejected");
      assert.equal(order[order.indexOf("AsResources") + 1], tail);
    });

    test(`${network}: collection owner pallets and context view functions in the runtime metadata`, () => {
      const runtime = claim.readPeopleRuntime(metadata);
      assert.equal(runtime.palletIndexes.get("People"), 51, ">> FAIL: runtime: the People collection owner is pallet 51");
      assert.equal(runtime.palletIndexes.get("PeopleLite"), 62, ">> FAIL: runtime: the LitePeople collection owner is pallet 62");
      assert.ok(runtime.viewFunctions.has("Resources.notification_context_for"));
      assert.ok(runtime.viewFunctions.has("Resources.stmt_store_slot_context_for"));
    });

    test(`${network}: personhood extensions get neutral values and the standard ones keep papi's bytes`, () => {
      const { pipeline } = claim.readPeopleRuntime(metadata);
      const standard = standardExtensions(metadata);
      const layout = claim.layoutClaimExtensions(pipeline, standard);
      assert.deepEqual(layout.byIdentifier.CheckNonce, standard.CheckNonce);
      assert.deepEqual([...layout.byIdentifier.UnitTransactionExtension.value], []);
      assert.deepEqual([...layout.byIdentifier.AsPerson.value], [0], ">> FAIL: layout: an unused origin extension must be None");
      assert.deepEqual([...layout.byIdentifier.RestrictOrigins.value], [0]);
      assert.equal(layout.byIdentifier.VerifyMultiSignature.value.length, 1, ">> FAIL: layout: VerifyMultiSignature must be the Disabled variant");
      assert.equal(layout.byIdentifier.AsResources, undefined);
    });
  }

  test("the proof signs the call and only the extensions after AsResources", () => {
    const { pipeline } = claim.readPeopleRuntime(PASEO_NEXT_V2_PEOPLE);
    const layout = claim.layoutClaimExtensions(pipeline, standardExtensions(PASEO_NEXT_V2_PEOPLE));
    const message = claim.claimProofMessage(CALL, pipeline, layout);
    const before = structuredClone(layout);
    before.byIdentifier.AsPerson = { value: new Uint8Array([1, 2]), additionalSigned: new Uint8Array() };
    assert.equal(bytesToHex(claim.claimProofMessage(CALL, pipeline, before)), bytesToHex(message),
      ">> FAIL: implication: extensions up to AsResources are not part of what the proof signs");
    const after = structuredClone(layout);
    after.byIdentifier.CheckNonce = { value: new Uint8Array([4]), additionalSigned: new Uint8Array() };
    assert.notEqual(bytesToHex(claim.claimProofMessage(CALL, pipeline, after)), bytesToHex(message),
      ">> FAIL: implication: a changed tail extension must change the signed message");
    assert.notEqual(bytesToHex(claim.claimProofMessage(new Uint8Array([63, 12, 9]), pipeline, layout)), bytesToHex(message));
  });

  test("the AsResources value carries the proof, ring, revision and collection", () => {
    const { pipeline } = claim.readPeopleRuntime(PASEO_NEXT_V2_PEOPLE);
    const { value, additionalSigned } = claim.encodeClaimAuthorization(pipeline, PROOF, { ringIndex: 53, revision: 114, person: PERSON });
    assert.equal(value[0], 1, ">> FAIL: as-resources: the extension value is Some");
    assert.deepEqual([...value.slice(2, 4)], [0x45, 0x0c], ">> FAIL: as-resources: the proof is a 785-byte vector");
    assert.deepEqual([...value.slice(4, 789)], [...PROOF]);
    assert.deepEqual([...value.slice(789)], [53, 0, 0, 0, 114, 0, 0, 0, 1], ">> FAIL: as-resources: ring 53, revision 114, LitePeople");
    assert.equal(additionalSigned.length, 0);
  });
});

describe("long-term storage claim: chain state", () => {
  const RUNTIME = claim.readPeopleRuntime(PASEO_NEXT_V2_PEOPLE);

  test("collection identifier from Members.IdentifiersOf of the collection's pallet", async () => {
    assert.equal(await claim.readCollectionIdentifier(peopleApi(), RUNTIME, "People", "0xf1"), PEOPLE_IDENTIFIER);
    assert.equal(await claim.readCollectionIdentifier(peopleApi(), RUNTIME, "LitePeople", "0xf1"), LITE_PEOPLE_IDENTIFIER,
      ">> FAIL: identifiers: the ring lookup must use the collection the chain lists, not a built-in value");
    const ambiguous = peopleApi({ owners: { 51: [PEOPLE_IDENTIFIER], 62: [LITE_PEOPLE_IDENTIFIER, PEOPLE_IDENTIFIER] } });
    await assert.rejects(claim.readCollectionIdentifier(ambiguous, RUNTIME, "LitePeople", "0xf1"), (error) =>
      error.kind === "Unsupported" && /2 collections of the PeopleLite pallet/.test(error.message),
      ">> FAIL: identifiers: a pallet with several collections gives no single ring to prove membership in");
    const withoutLitePallet = { ...RUNTIME, palletIndexes: new Map([["People", 51]]) };
    await assert.rejects(claim.readCollectionIdentifier(peopleApi(), withoutLitePallet, "LitePeople", "0xf1"), (error) =>
      error.kind === "Unsupported" && /no PeopleLite pallet/.test(error.message));
  });

  test("context derivation check against the runtime's context view functions", async () => {
    assert.deepEqual(await claim.checkContextDerivation(peopleApi(), RUNTIME, PASEO, 1481), [
      "Resources.notification_context_for",
      "Resources.stmt_store_slot_context_for",
    ], ">> FAIL: context-check: the prefix, product, network suffix and layout must reproduce the chain's contexts");
    const drifted = peopleApi({ contexts: { ...PASEO_CONTEXTS_1481, stmt_store_slot_context_for: `0x${"00".repeat(32)}` } });
    await assert.rejects(claim.checkContextDerivation(drifted, RUNTIME, PASEO, 1481), (error) =>
      error.kind === "Unsupported" && /stmt_store_slot_context_for\(1481, 0\)/.test(error.message));
    await assert.rejects(claim.checkContextDerivation(peopleApi(), RUNTIME, new TextEncoder().encode("dot"), 1481), (error) =>
      error.kind === "Unsupported", ">> FAIL: context-check: a wrong network suffix must not pass");
    const withoutViews = { ...RUNTIME, viewFunctions: new Set() };
    assert.deepEqual(await claim.checkContextDerivation(peopleApi(), withoutViews, PASEO, 1481), []);
  });

  test("the person key included in a ring gives the members the ring root covers", async () => {
    const membership = await claim.findRingMembership(peopleApi({ positions: INCLUDED }), PERSON, LITE_PEOPLE_IDENTIFIER, "0xf1");
    assert.equal(membership.person.collection, "LitePeople");
    assert.equal(membership.ringIndex, 53);
    assert.equal(membership.ringExponent, 9);
    assert.equal(membership.revision, 7);
    assert.equal(membership.members.length, 2, ">> FAIL: ring: keys past RingKeysStatus.included are not in the root yet");
  });

  test("key registered in the other collection: not a person in the named one", async () => {
    const api = peopleApi({ positions: { [`${PEOPLE_IDENTIFIER} ${bytesToHex(PERSON.memberKey)}`]: INCLUDED[LITE_PEOPLE_IDENTIFIER] } });
    await assert.rejects(claim.findRingMembership(api, PERSON, LITE_PEOPLE_IDENTIFIER, "0xf1"), (error) =>
      error.kind === "NotAPerson" && /LitePeople collection/.test(error.message) && /other collection/.test(error.message),
      ">> FAIL: collection: the lookup must stay in the named collection, and the error must point at the collection value");
  });

  test("a key waiting in the onboarding queue is a retryable state", async () => {
    const api = peopleApi({ positions: { [LITE_PEOPLE_IDENTIFIER]: { type: "Onboarding", value: {} } } });
    await assert.rejects(claim.findRingMembership(api, PERSON, LITE_PEOPLE_IDENTIFIER, "0xf1"), (error) =>
      error.kind === "NotInRing" && error.retryable === true);
  });

  test("unlisted key: permanent error", async () => {
    await assert.rejects(claim.findRingMembership(peopleApi(), PERSON, LITE_PEOPLE_IDENTIFIER, "0xf1"), (error) =>
      error.kind === "NotAPerson" && error.retryable === false);
  });

  test("the claim period from Timestamp.Now and LongTermStoragePeriodDuration", async () => {
    assert.deepEqual(await claim.readClaimPeriod(peopleApi(), "0xf1"), PERIOD);
  });

  test("the claim takes the first counter whose alias is not spent this period", async () => {
    const spent = new Set([bytesToHex(claim.longTermStorageContext(PASEO, 1481, 0))]);
    const slot = await claim.findClaimSlot(peopleApi({ spent }), PERSON, PASEO, PERIOD, aliasOfContext, new Set());
    assert.equal(slot.counter, 1, ">> FAIL: slot: a spent alias would be rejected by the chain");
  });

  test("the counters of a period are read in one batch", async () => {
    const api = peopleApi({ claimsPerPeriod: 100 });
    const batches = [];
    api.query.Resources.SpentLongTermStorageAliases.getValues = async (keys) => {
      batches.push(keys.length);
      return keys.map(() => undefined);
    };
    const slot = await claim.findClaimSlot(api, PERSON, PASEO, PERIOD, aliasOfContext, new Set([0]));
    assert.deepEqual(batches, [99],
      ">> FAIL: slot: one read per counter costs a person with many claims in the period up to 100 round trips before every claim");
    assert.equal(slot.counter, 1);
  });

  test("when every counter is spent the error names the next period", async () => {
    const spent = new Set([0, 1, 2].map((counter) => bytesToHex(claim.longTermStorageContext(PASEO, 1481, counter))));
    await assert.rejects(claim.findClaimSlot(peopleApi({ spent }), PERSON, PASEO, PERIOD, aliasOfContext, new Set()), (error) =>
      error.kind === "ClaimsExhausted" && /2026-10-22T00:00:00.000Z/.test(error.message));
  });
});

describe("long-term storage claim: submission", () => {
  const counterAlias = (counter) => bytesToHex(claim.longTermStorageContext(PASEO, 1481, counter));

  const invalidTransaction = () => Object.assign(new Error('{"type":"Invalid","value":{"type":"Stale"}}'), { name: "InvalidTxError" });

  function clientWithFailedFirstClaim(api, submitted, failure, onFailure) {
    return {
      ...claimClient(api, [], submitted),
      submitAndWatch: (bytes) => ({
        subscribe: ({ next, error }) => {
          submitted.push(bytes);
          if (submitted.length === 1) {
            onFailure();
            error(failure);
          } else {
            next({ type: "finalized", ok: true, events: [{ type: "Resources", value: { type: "LongTermStorageClaimed" } }], block: { hash: `0xb${submitted.length}` } });
          }
          return { unsubscribe() {} };
        },
      }),
    };
  }

  const clientWithRejectedFirstClaim = (api, submitted, onRejection) => clientWithFailedFirstClaim(api, submitted, invalidTransaction(), onRejection);

  test("counter that another claim of the person took at the same moment: claim with the next counter", async () => {
    const transactions = [];
    const submitted = [];
    const spent = new Set();
    const api = peopleApi({ positions: INCLUDED, transactions, spent });
    const lines = [];
    const result = await claimWith(clientWithRejectedFirstClaim(api, submitted, () => spent.add(counterAlias(0))), { log: (line) => lines.push(line) });
    assert.deepEqual(transactions.map((args) => args.counter), [0, 1],
      ">> FAIL: claim race: two CI runs that share one person and start together must both get an authorization, not fail on the counter the other run took");
    assert.equal(result.counter, 1);
    assert.ok(lines.some((line) => /counter 0 .*another claim/.test(line)));
  });

  test("counter of a claim still in the transaction pool: wait until the chain shows it as spent", async () => {
    const transactions = [];
    const submitted = [];
    const api = peopleApi({ positions: INCLUDED, transactions });
    let reads = 0;
    let rejected = false;
    api.query.Resources.SpentLongTermStorageAliases.getValue = async (_period, alias) => {
      if (!rejected || alias !== counterAlias(0)) return undefined;
      reads += 1;
      return reads >= 3 ? null : undefined;
    };
    const result = await claimWith(clientWithRejectedFirstClaim(api, submitted, () => { rejected = true; }), { aliasWait: { timeoutMs: 1000, pollMs: 5 } });
    assert.deepEqual(transactions.map((args) => args.counter), [0, 1],
      ">> FAIL: claim race: the pool rejects the second claim before the first one is in a block, so the counter must be checked again for a while");
    assert.equal(result.counter, 1);
  });

  test("rejected claim whose counter stays unused: the rejection stays an error", async () => {
    const transactions = [];
    const submitted = [];
    const api = peopleApi({ positions: INCLUDED, transactions });
    await assert.rejects(
      claimWith(clientWithRejectedFirstClaim(api, submitted, () => {})),
      (error) => error.kind === "Rejected" && /Stale/.test(error.message),
      ">> FAIL: claim race: a rejection with another cause must not spend the next counter",
    );
    assert.deepEqual(transactions.map((args) => args.counter), [0]);
  });

  test("connection failure after the claim was sent: no other counter, also when the counter shows as spent", async () => {
    const transactions = [];
    const submitted = [];
    const spent = new Set();
    const api = peopleApi({ positions: INCLUDED, transactions, spent });
    const client = clientWithFailedFirstClaim(api, submitted, new Error("WS halted"), () => spent.add(counterAlias(0)));
    await assert.rejects(
      claimWith(client),
      (error) => error.kind === "Unconfirmed" && error.retryable === true && /WS halted/.test(error.message) && /run again/.test(error.message),
      ">> FAIL: unconfirmed claim: the spent counter can be this run's own claim, so a second claim would waste one of the person's claims; the next run reads the Bulletin authorization first",
    );
    assert.deepEqual(transactions.map((args) => args.counter), [0]);
  });

  test("claim without a result within the time limit: the run ends and takes no other counter", { timeout: 5_000 }, async () => {
    const transactions = [];
    const spent = new Set();
    const api = peopleApi({ positions: INCLUDED, transactions, spent });
    let tracked = false;
    const client = {
      ...claimClient(api),
      submitAndWatch: () => ({
        subscribe: () => {
          tracked = true;
          spent.add(counterAlias(0));
          return { unsubscribe() { tracked = false; } };
        },
      }),
    };
    await assert.rejects(
      claimWith(client, { resultTimeoutMs: 20 }),
      (error) => error.kind === "Unconfirmed" && error.retryable === true && /0\.02 s/.test(error.message) && /run again/.test(error.message),
      ">> FAIL: unconfirmed claim: a People chain that does not finalize must not hold a CI run forever, and a claim in a best block must not lead to a second claim",
    );
    assert.deepEqual(transactions.map((args) => args.counter), [0]);
    assert.equal(tracked, false, ">> FAIL: unconfirmed claim: a claim that the run gave up on must not stay subscribed");
  });

  test("result of a claim: its time limit stops", async () => {
    const api = peopleApi({ positions: INCLUDED });
    const pendingTimers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
    const before = pendingTimers();
    const result = await claimWith(claimClient(api, ["LongTermStorageClaimed"]), { resultTimeoutMs: 60_000 });
    assert.equal(result.counter, 0);
    assert.ok(pendingTimers() <= before,
      ">> FAIL: unconfirmed claim: a time limit that keeps running after the result holds the process open after the deploy");
  });

  test("a claim whose allocation failed retries with the next counter", async () => {
    const transactions = [];
    const submitted = [];
    const api = peopleApi({ positions: INCLUDED, transactions });
    const client = claimClient(api, ["LongTermStorageAllocationFailed", "LongTermStorageClaimed"], submitted);
    const lines = [];
    const result = await claimWith(client, { log: (line) => lines.push(line) });
    assert.deepEqual(transactions.map((args) => args.counter), [0, 1], ">> FAIL: allocation: a burned counter is not retried");
    assert.deepEqual(transactions.map((args) => args.account_id), [ACCOUNT, ACCOUNT]);
    assert.equal(result.counter, 1);
    assert.equal(result.blockHash, "0xb2");
    const extrinsic = submitted[1];
    const body = extrinsic.slice(2);
    assert.equal(body[0], 0x45, ">> FAIL: extrinsic: a claim is a V5 general transaction");
    assert.equal(body[1], 1, ">> FAIL: extrinsic: the extension version must be the AsResources pipeline");
    assert.ok(bytesToHex(extrinsic).includes(bytesToHex(PROOF).slice(2)), ">> FAIL: extrinsic: the proof is missing");
    assert.ok(bytesToHex(extrinsic).endsWith(bytesToHex(CALL).slice(2)), ">> FAIL: extrinsic: the call comes last");
    assert.ok(lines.some((line) => /ring 53/.test(line)));
    assert.ok(lines.some((line) => /matches Resources\.notification_context_for and Resources\.stmt_store_slot_context_for/.test(line)));
  });

  test("the claim supplies the pipeline extensions papi cannot build itself (#1838)", async () => {
    const submitted = [];
    const api = peopleApi({ positions: INCLUDED, papiExtensions: "none" });
    const result = await claimWith(claimClient(api, ["LongTermStorageClaimed"], submitted));
    assert.equal(result.counter, 0,
      ">> FAIL: capture: VerifyMultiSignature is in the AsResources pipeline and papi cannot encode it without a value, so the claim must pass one");
    const body = submitted[0].slice(2);
    assert.equal(body[1], 1, ">> FAIL: extrinsic: the extension version must be the AsResources pipeline");
    assert.equal(body[2], 0x00, ">> FAIL: extrinsic: VerifyMultiSignature must be Disabled");
  });

  test("a context derivation that differs from the runtime stops the claim before any proof", async () => {
    const transactions = [];
    const submitted = [];
    const api = peopleApi({ positions: INCLUDED, transactions, contexts: { ...PASEO_CONTEXTS_1481, notification_context_for: `0x${"11".repeat(32)}` } });
    await assert.rejects(
      claimWith(claimClient(api, ["LongTermStorageClaimed"], submitted)),
      (error) => error.kind === "Unsupported" && error.retryable === false,
    );
    assert.equal(transactions.length + submitted.length, 0, ">> FAIL: context-check: a proof for a context the runtime does not use fails on chain");
  });

  test("a claim that fails in a best block is a rejection before finalization", async () => {
    const api = peopleApi({ positions: INCLUDED });
    const client = {
      ...claimClient(api),
      submitAndWatch: () => ({
        subscribe: ({ next }) => {
          next({ type: "inBestBlock", ok: false, block: { hash: "0xb1" }, dispatchError: { type: "Module" } });
          return { unsubscribe() {} };
        },
      }),
    };
    await assert.rejects(
      claimWith(client),
      (error) => error.kind === "Rejected" && /failed in block 0xb1/.test(error.message),
      ">> FAIL: submission: a failed dispatch must end the claim instead of waiting for a finalized event that reports nothing",
    );
  });

  test("a finalized claim without a long-term storage event is a rejection", async () => {
    const api = peopleApi({ positions: INCLUDED });
    const client = claimClient(api, ["Unrelated"]);
    await assert.rejects(claimWith(client), (error) => error.kind === "Rejected" && error.retryable === true);
  });

  test("a proof whose alias differs from the slot alias is never submitted", async () => {
    const submitted = [];
    const api = peopleApi({ positions: INCLUDED });
    await assert.rejects(
      claimWith(claimClient(api, ["LongTermStorageClaimed"], submitted), {
        buildRingProof: async () => ({ proof: PROOF, alias: new Uint8Array(32) }),
      }),
      (error) => error.kind === "Client",
    );
    assert.equal(submitted.length, 0, ">> FAIL: alias: a mismatching proof would burn nothing but fail on chain");
  });
});

describe("long-term storage claim: manifest phase", () => {
  const manifestRun = (home, options) => publishManifest({
    loaded: {
      config: {
        domain: "claimmanifest.paseo",
        displayName: "Claim",
        description: "Claim manifest.",
        icon: { path: "./missing-icon.png", format: "png" },
        executables: [],
      },
      sourcePath: path.join("test", "fixtures", "no-such-product", "polkadot-app-deploy.config.mjs"),
    },
    domain: "claimmanifest.paseo",
    stack: writeLocalStack(home),
    ...options,
  });
  const claimOptions = { claimLongTermStorage: "lite", personRingVrfEntropy: PERSON_RING_VRF_ENTROPY };

  function restoreBulletinSelection(saved) {
    if (saved.stack) setBulletinStack(saved.stack);
    else setBulletinEndpoints(saved.endpoints);
  }

  test("with the flag and without a mnemonic or with a wrong collection: permanent error before any upload", async (t) => {
    const saved = bulletinSelection;
    t.after(() => restoreBulletinSelection(saved));
    await withIsolatedHome(async (home) => {
      await assert.rejects(manifestRun(home, claimOptions),
        (error) => error instanceof NonRetryableError && /requires --mnemonic/.test(error.message),
        ">> FAIL: manifest phase: without a mnemonic a pool account stores the manifest files, and the flag does not claim for it");
      await assert.rejects(manifestRun(home, { mnemonic: DEV_PHRASE, ...claimOptions, claimLongTermStorage: "both" }),
        (error) => error instanceof NonRetryableError && /full or lite/.test(error.message));
    });
  });

  test("claim settings: from the CLI to the manifest phase, and from both phases to the storage provider", () => {
    const cli = fs.readFileSync("bin/polkadot-app-deploy", "utf8");
    const manifestCall = cli.slice(cli.indexOf("await publishManifest({"));
    assert.match(manifestCall.slice(0, manifestCall.indexOf("});")),
      /claimLongTermStorage: flags\.claimLongTermStorage,\s*personRingVrfEntropy: process\.env\.PERSON_RING_VRF_ENTROPY,/,
      ">> FAIL: manifest phase: without the claim settings an expired authorization fails the manifest publish, or the testnet authorizer renews it");
    assert.match(fs.readFileSync("src/manifest/publish.ts", "utf8"), /selectStorageReconnect\(signerOpts, longTermStorageClaim\)/,
      ">> FAIL: manifest phase: the storage provider of the manifest files must claim when the authorization is missing");
    assert.match(fs.readFileSync("src/deploy.ts", "utf8"), /selectStorageReconnect\(options, longTermStorageClaim\)/,
      ">> FAIL: deploy: the storage provider of the content must claim when the authorization is missing");
  });
});
