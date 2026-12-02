import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { DEV_PHRASE, mnemonicToEntropy } from "@polkadot-labs/hdkd-helpers";
import * as verifiable from "verifiablejs/nodejs";

const { e2eDevPerson, e2eDevPersonEntropy, E2E_PERSON_JUNCTION } = await import("../tools/lib/e2e-dev-person.mjs");
const { registrationMessage, registrationFunding, simulatedRegistrationFee, waitingProblem, devPersonState } = await import("../tools/setup-e2e-dev-person.mjs");
const { blake2b256Keyed } = await import("../dist/personhood/hashing.js");
const { productChainCode, productIndexBytes } = await import("../dist/product-account.js");
const { bytesToHex } = await import("../dist/personhood/encoding.js");

const ringVrfRoot = blake2b256Keyed(mnemonicToEntropy(DEV_PHRASE), new TextEncoder().encode("ring-vrf"));
const domainEntropy = (product) => blake2b256Keyed(ringVrfRoot, productChainCode(product));
const PRODUCTS = ["peopl.paseo", "peopl.testnet"];
const CANDIDATE = "registering-account";
const POT = "people-lite-pot";
const feeTransfer = (overrides = {}) => ({ type: "Balances", value: { type: "Transfer", value: { from: CANDIDATE, to: POT, amount: 750_000_000_000n, ...overrides } } });
const dispatchedAs = (result) => ({ type: "Utility", value: { type: "DispatchedAs", value: { result } } });

describe("E2E dev person key", () => {
  test("entropy: dev phrase, the network's personhood product, the E2E junction", () => {
    for (const product of PRODUCTS) {
      assert.equal(
        bytesToHex(e2eDevPersonEntropy(product)),
        bytesToHex(blake2b256Keyed(domainEntropy(product), productChainCode(E2E_PERSON_JUNCTION))),
        ">> FAIL: dev person: the key must follow RFC-0022 under the personhood product of the network the claim runs on",
      );
    }
    assert.notEqual(bytesToHex(e2eDevPersonEntropy(PRODUCTS[0])), bytesToHex(e2eDevPersonEntropy(PRODUCTS[1])));
  });

  test("never one of the app's person keys of the dev phrase", () => {
    for (const product of PRODUCTS) {
      for (const index of [0, 1]) {
        assert.notEqual(
          bytesToHex(e2eDevPersonEntropy(product)),
          bytesToHex(blake2b256Keyed(domainEntropy(product), productIndexBytes(index))),
          ">> FAIL: dev person: app tests with the dev phrase already spend the claims of its app keys",
        );
      }
    }
  });

  test("dev person of a People chain: lite person under the product of the chain's network suffix", async () => {
    const peopleApi = { query: { NetworkSuffix: { NetworkSuffix: { getValue: async () => new TextEncoder().encode("testnet") } } } };
    const { product, person } = await e2eDevPerson(peopleApi);
    assert.equal(product, "peopl.testnet");
    assert.equal(person.collection, "LitePeople");
    assert.equal(bytesToHex(person.memberKey), bytesToHex(verifiable.member_from_entropy(e2eDevPersonEntropy("peopl.testnet"))),
      ">> FAIL: dev person: the setup tool and the S-CLAIM scenario must derive the same key, or the scenario looks up a key that the tool never registered");
  });
});

describe("dev person registration", () => {
  test("registration message: prefix, account, member key; the dev person key signs it", () => {
    const account = new Uint8Array(32).fill(7);
    const entropy = e2eDevPersonEntropy(PRODUCTS[0]);
    const member = verifiable.member_from_entropy(entropy);
    const message = registrationMessage(account, member);
    assert.equal(new TextDecoder().decode(message.slice(0, 30)), "pop:people-lite:register using");
    assert.deepEqual([...message.slice(30, 62)], [...account]);
    assert.deepEqual([...message.slice(62)], [...member],
      ">> FAIL: registration: PeopleLite checks the signature over prefix ‖ account ‖ key, so any other layout is rejected");
    assert.equal(verifiable.verify_signature(verifiable.sign(entropy, message), message, member), true);
  });

  test("funding: up to the fee, the existential deposit and twice the transaction fee", () => {
    const amounts = { fee: 750n, existentialDeposit: 10n, transactionFee: 3n };
    assert.equal(registrationFunding({ balance: 0n, ...amounts }), 766n,
      ">> FAIL: funding: the fee transfer keeps the account alive, so the account needs the existential deposit on top of the fee, and the transaction fee before it");
    assert.equal(registrationFunding({ balance: 700n, ...amounts }), 66n,
      ">> FAIL: funding: a top-up by a flat amount leaves a partly funded account short of the fee");
    assert.equal(registrationFunding({ balance: 766n, ...amounts }), 0n);
    assert.equal(registrationFunding({ balance: 5000n, ...amounts }), 0n);
  });

  test("simulated registration fee: the transfer from the registering account to the PeopleLite pot", () => {
    const events = [
      { type: "Balances", value: { type: "BalanceSet", value: { who: CANDIDATE, free: 5n } } },
      feeTransfer({ from: POT, to: CANDIDATE, amount: 1n }),
      feeTransfer(),
      dispatchedAs({ success: true, value: undefined }),
    ];
    assert.equal(simulatedRegistrationFee(events, { candidate: CANDIDATE, pot: POT }), 750_000_000_000n,
      ">> FAIL: simulated fee: the chain's own transfer to the pot is the fee, whatever the parameter or the runtime default says");
  });

  test("simulated registration that the chain rejects: the dispatch error, no fee", () => {
    const rejection = { type: "Module", value: { type: "PeopleLite", value: { type: "InvalidProofOfOwnership" } } };
    assert.throws(
      () => simulatedRegistrationFee([dispatchedAs({ success: false, value: rejection })], { candidate: CANDIDATE, pot: POT }),
      /the People chain rejects the registration in a dry run: .*PeopleLite.*InvalidProofOfOwnership/,
      ">> FAIL: simulated rejection: a wrong registration message must show before the account is funded",
    );
  });

  test("simulated registration without its events: an error, never a fee of zero", () => {
    assert.throws(() => simulatedRegistrationFee([feeTransfer()], { candidate: CANDIDATE, pot: POT }), /no Utility\.DispatchedAs event/);
    assert.throws(
      () => simulatedRegistrationFee([dispatchedAs({ success: true, value: undefined })], { candidate: CANDIDATE, pot: POT }),
      /no fee transfer to the PeopleLite pot/,
    );
  });

  test("waiting problem: the chain's reason and the onboarding size of the collection", () => {
    const detail = "member key 0xc5b4…fec8 is Onboarding in the LitePeople collection, not in a ring yet";
    assert.equal(
      waitingProblem({ detail, onboardingSize: 3 }),
      `${detail}; the collection onboards keys in groups of at least 3 (Members.OnboardingSize); run again later`,
      ">> FAIL: waiting problem: a queued key can wait for other registrations, and only the chain's onboarding size tells how many",
    );
  });

  test("state: usable in a ring, absent, waiting for a ring; another failure is not a state", async () => {
    const failing = (kind, message) => async () => { throw Object.assign(new Error(message), { kind }); };
    assert.deepEqual(await devPersonState(async () => ({ ringIndex: 4, members: [] })), { state: "usable", ok: true, ringIndex: 4 });
    assert.deepEqual(await devPersonState(failing("NotAPerson", "not listed")), { state: "absent", ok: false });
    assert.deepEqual(await devPersonState(failing("NotInRing", "ring 4 has no root yet")),
      { state: "waiting for a ring", ok: false, detail: "ring 4 has no root yet" },
      ">> FAIL: dev person state: a claim needs the key inside a ring root, not only in the collection");
    await assert.rejects(devPersonState(failing("Unsupported", "no collection")), /no collection/,
      ">> FAIL: dev person state: a runtime that cannot serve claims must stop the tool, not look like a key that waits");
  });
});
