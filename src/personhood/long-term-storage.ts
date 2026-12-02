// @ts-ignore
import * as verifiable from "verifiablejs/nodejs";
import { Enum } from "polkadot-api";
import type { PolkadotClient } from "polkadot-api";
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import {
  blake2_256,
  buildImplicationMessage,
  buildV5GeneralExtrinsic,
  bytesToHex,
  concatBytes,
  encodeMembers,
  hexToBytes,
  type ExtensionValues,
} from "./encoding.js";
import { PROOF_BYTES } from "./constants.js";
import { captureExtensions } from "./capture.js";
import { NonRetryableError } from "../errors.js";
import { formatDispatchError } from "../dotns.js";
import { withTimeout } from "../pool.js";
import { setDeployAttribute, type DeployErrorKind } from "../telemetry.js";
import { makeOneShotBuildRingProof } from "./ring-proof.js";
import type { BuildRingProof, RingExponent } from "./claim-pgas.js";
import { connectPeopleClient, type PeopleClientResult } from "./people-client.js";
import type { Stack } from "../stacks.js";

const AUTHORIZER = "AsResources";
const PERSONHOOD_PRODUCT_NAME = "peopl";
const CONTEXT_PREFIX = new TextEncoder().encode(`product/${PERSONHOOD_PRODUCT_NAME}.`);
const CONTEXT_SEPARATOR = new TextEncoder().encode("/");
const SYSTEM_SUFFIX_PREFIX = new TextEncoder().encode("sys/");
const NOTIFICATION_FAMILY = 1;
const STATEMENT_STORE_SLOT_FAMILY = 2;
const LONG_TERM_STORAGE_FAMILY = 3;
const CONTEXT_VIEW_FUNCTIONS = [
  { name: "notification_context_for", family: NOTIFICATION_FAMILY },
  { name: "stmt_store_slot_context_for", family: STATEMENT_STORE_SLOT_FAMILY },
] as const;
const COLLECTION_OWNER_PALLETS = { People: "People", LitePeople: "PeopleLite" } as const;
const MEMBERSHIP_COLLECTIONS: Record<PersonCollection, MembershipCollection> = { full: "People", lite: "LitePeople" };
const CLAIM_ATTEMPTS = 3;
const CLAIM_RESULT_TIMEOUT_MS = 180_000;
const UNCONFIRMED_CLAIM_ADVICE = "it may still be included, run again to continue";
const ALIAS_WAIT = { timeoutMs: 30_000, pollMs: 3_000 };
const CLAIMANT_CHECK_TIMEOUT_MS = 30_000;
const NEUTRAL_EXTENSION_VALUES: Record<string, unknown> = {
  VerifyMultiSignature: Enum("Disabled"),
  RestrictOrigins: false,
};

type MembershipCollection = "People" | "LitePeople";

export type PersonCollection = "full" | "lite";

export interface LongTermStorageClaimSettings {
  personRingVrfEntropy: Uint8Array;
  collection: PersonCollection;
}

export interface LongTermStorageClaimant extends LongTermStorageClaimSettings {
  stack: Stack;
}

type LongTermStorageClaimErrorKind =
  | "NotAPerson"
  | "NotInRing"
  | "ClaimsExhausted"
  | "Unsupported"
  | "Rejected"
  | "Unconfirmed"
  | "AllocationFailed"
  | "AuthorizationPending"
  | "Client";

const ERROR_PROPERTIES: Record<LongTermStorageClaimErrorKind, { retryable: boolean; deployErrorKind: DeployErrorKind }> = {
  NotAPerson: { retryable: false, deployErrorKind: "storage.claim_ineligible" },
  NotInRing: { retryable: true, deployErrorKind: "storage.claim_ineligible" },
  ClaimsExhausted: { retryable: true, deployErrorKind: "storage.claim_ineligible" },
  Unsupported: { retryable: false, deployErrorKind: "storage.claim_incomplete" },
  Rejected: { retryable: true, deployErrorKind: "storage.claim_incomplete" },
  Unconfirmed: { retryable: true, deployErrorKind: "storage.claim_incomplete" },
  AllocationFailed: { retryable: true, deployErrorKind: "storage.claim_incomplete" },
  AuthorizationPending: { retryable: true, deployErrorKind: "storage.claim_incomplete" },
  Client: { retryable: false, deployErrorKind: "tool.invariant" },
};

export class LongTermStorageClaimError extends Error {
  public readonly kind: LongTermStorageClaimErrorKind;
  public readonly retryable: boolean;
  public readonly deployErrorKind: DeployErrorKind;

  constructor(message: string, kind: LongTermStorageClaimErrorKind, options: ErrorOptions = {}) {
    super(message, options);
    this.name = "LongTermStorageClaimError";
    this.kind = kind;
    this.retryable = ERROR_PROPERTIES[kind].retryable;
    this.deployErrorKind = ERROR_PROPERTIES[kind].deployErrorKind;
  }
}

export function claimFailure(subject: string, cause: unknown): Error {
  if (cause instanceof NonRetryableError) return cause;
  const message = `${subject} failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  if (!(cause instanceof LongTermStorageClaimError)) return new Error(message, { cause });
  const failure = cause.retryable ? new Error(message, { cause }) : new NonRetryableError(message, { cause });
  return Object.assign(failure, { deployErrorKind: cause.deployErrorKind });
}

interface PersonKey {
  collection: MembershipCollection;
  entropy: Uint8Array;
  memberKey: Uint8Array;
}

interface ClaimPeriod {
  index: number;
  durationSeconds: number;
}

interface PeopleRuntime {
  pipeline: ClaimPipeline;
  palletIndexes: ReadonlyMap<string, number>;
  viewFunctions: ReadonlySet<string>;
}

interface RingMembership {
  person: PersonKey;
  ringIndex: number;
  ringExponent: RingExponent;
  revision: number;
  members: Uint8Array[];
}

interface ClaimSlot {
  counter: number;
  context: Uint8Array;
  alias: Uint8Array;
}

interface ClaimPipeline {
  version: number;
  entries: Array<{ identifier: string; type: number; additionalSigned: number }>;
  encode: (typeId: number, value: unknown) => Uint8Array;
}

interface LongTermStorageClaimResult {
  counter: number;
  blockHash: string;
}

type AliasInContext = (entropy: Uint8Array, context: Uint8Array) => Uint8Array;
type ValidateProof = (ringExponent: RingExponent, proof: Uint8Array, members: Uint8Array, context: Uint8Array, message: Uint8Array) => Uint8Array;
type ClaimTransaction = Parameters<typeof captureExtensions>[0];

interface CollectionOwner {
  type: "External";
  value: { parents: 0; interior: { type: "X1"; value: { type: "PalletInstance"; value: number } } };
}

interface PeopleApi {
  constants: {
    Resources: { LongTermStoragePeriodDuration: () => Promise<number> };
  };
  view: {
    Resources: {
      get_long_term_storage_claims_per_period: () => Promise<number>;
      notification_context_for: (period: number, seq: number) => Promise<string>;
      stmt_store_slot_context_for: (period: number, seq: number) => Promise<string>;
    };
  };
  query: {
    Timestamp: { Now: { getValue: (options?: { at: string }) => Promise<bigint> } };
    NetworkSuffix: { NetworkSuffix: { getValue: (options?: { at: string }) => Promise<Uint8Array> } };
    Members: {
      IdentifiersOf: {
        getValue: (owner: CollectionOwner, options?: { at: string }) => Promise<string[] | undefined>;
      };
      Members: {
        getValue: (
          collection: string,
          memberKey: string,
          options?: { at: string },
        ) => Promise<{ type: string; value: { ring_index: number } } | undefined>;
      };
      Collections: {
        getValue: (collection: string, options?: { at: string }) => Promise<{ ring_size: { type: string } } | undefined>;
      };
      Root: {
        getValue: (collection: string, ringIndex: number, options?: { at: string }) => Promise<{ revision: number } | undefined>;
      };
      RingKeysStatus: {
        getValue: (
          collection: string,
          ringIndex: number,
          options?: { at: string },
        ) => Promise<{ total: number; included: number } | undefined>;
      };
      RingKeys: {
        getValue: (
          collection: string,
          ringIndex: number,
          page: number,
          options?: { at: string },
        ) => Promise<string[] | undefined>;
      };
    };
    Resources: {
      SpentLongTermStorageAliases: {
        getValue: (period: string, alias: string, options?: { at: string }) => Promise<unknown>;
        getValues: (keys: Array<[period: string, alias: string]>, options?: { at: string }) => Promise<unknown[]>;
      };
    };
  };
  tx: {
    Resources: {
      claim_long_term_storage: (args: { period: number; counter: number; account_id: string }) => ClaimTransaction;
    };
  };
}

const shortHex = (bytes: Uint8Array): string => {
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 10)}…${hex.slice(-4)}`;
};

export function personKeyFromEntropy(entropy: Uint8Array, collection: PersonCollection): PersonKey {
  return { collection: MEMBERSHIP_COLLECTIONS[collection], entropy, memberKey: verifiable.member_from_entropy(entropy) };
}

export function personhoodProduct(networkSuffix: Uint8Array): string {
  return `${PERSONHOOD_PRODUCT_NAME}.${new TextDecoder().decode(networkSuffix)}`;
}

function systemContextSuffix(family: number, value: number, tail = 0): Uint8Array {
  const suffix = new Uint8Array(32);
  suffix.set(SYSTEM_SUFFIX_PREFIX, 0);
  const view = new DataView(suffix.buffer);
  view.setUint32(4, family, true);
  view.setUint32(8, value, true);
  suffix[12] = tail;
  return suffix;
}

function personhoodContext(networkSuffix: Uint8Array, suffix: Uint8Array): Uint8Array {
  return blake2_256(concatBytes(CONTEXT_PREFIX, networkSuffix, CONTEXT_SEPARATOR, suffix));
}

export function longTermStorageContext(networkSuffix: Uint8Array, period: number, counter: number): Uint8Array {
  return personhoodContext(networkSuffix, systemContextSuffix(LONG_TERM_STORAGE_FAMILY, period, counter));
}

export async function checkContextDerivation(
  people: PeopleApi,
  runtime: PeopleRuntime,
  networkSuffix: Uint8Array,
  period: number,
): Promise<string[]> {
  const available = CONTEXT_VIEW_FUNCTIONS.filter(({ name }) => runtime.viewFunctions.has(`Resources.${name}`));
  return Promise.all(
    available.map(async ({ name, family }) => {
      const label = `Resources.${name}`;
      const chainContext = await people.view.Resources[name](period, 0);
      const derivedContext = bytesToHex(personhoodContext(networkSuffix, systemContextSuffix(family, period)));
      if (chainContext !== derivedContext) {
        throw new LongTermStorageClaimError(
          `the People runtime derives ring-VRF contexts differently: ${label}(${period}, 0) returned ${chainContext}, polkadot-app-deploy derived ${derivedContext}`,
          "Unsupported",
        );
      }
      return label;
    }),
  );
}

function palletOwner(palletIndex: number): CollectionOwner {
  return { type: "External", value: { parents: 0, interior: { type: "X1", value: { type: "PalletInstance", value: palletIndex } } } };
}

export async function readCollectionIdentifier(
  people: PeopleApi,
  runtime: PeopleRuntime,
  collection: MembershipCollection,
  at: string,
): Promise<string> {
  const pallet = COLLECTION_OWNER_PALLETS[collection];
  const palletIndex = runtime.palletIndexes.get(pallet);
  if (palletIndex === undefined) {
    throw new LongTermStorageClaimError(`the People runtime has no ${pallet} pallet, so it has no ${collection} collection`, "Unsupported");
  }
  const owned = (await people.query.Members.IdentifiersOf.getValue(palletOwner(palletIndex), { at })) ?? [];
  if (owned.length !== 1) {
    throw new LongTermStorageClaimError(
      `Members.IdentifiersOf lists ${owned.length} collections of the ${pallet} pallet, so there is no single ${collection} ring to prove membership in`,
      "Unsupported",
    );
  }
  return owned[0];
}

function periodKey(period: number): string {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, period, false);
  return bytesToHex(bytes);
}

function ringExponent(variant: string): RingExponent {
  if (variant === "R2e9") return 9;
  if (variant === "R2e10") return 10;
  if (variant === "R2e14") return 14;
  throw new LongTermStorageClaimError(`unsupported ring size ${variant}`, "Unsupported");
}

async function memberPosition(people: PeopleApi, person: PersonKey, identifier: string, at: string) {
  const position = await people.query.Members.Members.getValue(identifier, bytesToHex(person.memberKey), { at });
  if (!position) {
    throw new LongTermStorageClaimError(
      `the People chain does not list member key ${shortHex(person.memberKey)} in the ${person.collection} collection: ` +
        "either the key is in the other collection, or the entropy does not belong to a registered key",
      "NotAPerson",
    );
  }
  return position;
}

export async function findRingMembership(people: PeopleApi, person: PersonKey, identifier: string, at: string): Promise<RingMembership> {
  const memberKey = bytesToHex(person.memberKey);
  const position = await memberPosition(people, person, identifier, at);
  if (position.type !== "Included") {
    throw new LongTermStorageClaimError(
      `member key ${shortHex(person.memberKey)} is ${position.type} in the ${person.collection} collection, not in a ring yet`,
      "NotInRing",
    );
  }
  const ringIndex = position.value.ring_index;
  const [collection, root, status] = await Promise.all([
    people.query.Members.Collections.getValue(identifier, { at }),
    people.query.Members.Root.getValue(identifier, ringIndex, { at }),
    people.query.Members.RingKeysStatus.getValue(identifier, ringIndex, { at }),
  ]);
  if (!collection) throw new LongTermStorageClaimError(`the People chain has no ${person.collection} collection`, "Unsupported");
  if (!root || !status) throw new LongTermStorageClaimError(`${person.collection} ring ${ringIndex} has no root yet`, "NotInRing");
  const keys: string[] = [];
  for (let page = 0; keys.length < status.total; page++) {
    const pageKeys = await people.query.Members.RingKeys.getValue(identifier, ringIndex, page, { at });
    if (!pageKeys || pageKeys.length === 0) break;
    keys.push(...pageKeys);
  }
  const rootKeys = keys.slice(0, status.included);
  if (!rootKeys.includes(memberKey)) {
    throw new LongTermStorageClaimError(
      `the root of ${person.collection} ring ${ringIndex} does not cover member key ${shortHex(person.memberKey)} yet`,
      "NotInRing",
    );
  }
  return {
    person,
    ringIndex,
    ringExponent: ringExponent(collection.ring_size.type),
    revision: root.revision,
    members: rootKeys.map((key) => hexToBytes(key)),
  };
}

export async function readClaimPeriod(people: PeopleApi, at: string): Promise<ClaimPeriod> {
  const [durationSeconds, now] = await Promise.all([
    people.constants.Resources.LongTermStoragePeriodDuration(),
    people.query.Timestamp.Now.getValue({ at }),
  ]);
  return { index: Number(BigInt(now) / 1000n / BigInt(durationSeconds)), durationSeconds: Number(durationSeconds) };
}

async function aliasSpent(people: PeopleApi, period: number, alias: Uint8Array): Promise<boolean> {
  const entry = await people.query.Resources.SpentLongTermStorageAliases.getValue(periodKey(period), bytesToHex(alias), { at: "best" });
  return entry !== undefined;
}

async function aliasSpentWithin(people: PeopleApi, period: number, alias: Uint8Array, wait: { timeoutMs: number; pollMs: number }): Promise<boolean> {
  const deadline = Date.now() + wait.timeoutMs;
  while (!(await aliasSpent(people, period, alias))) {
    if (Date.now() + wait.pollMs > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, wait.pollMs));
  }
  return true;
}

export async function findClaimSlot(
  people: PeopleApi,
  person: PersonKey,
  networkSuffix: Uint8Array,
  period: ClaimPeriod,
  aliasInContext: AliasInContext,
  excluded: ReadonlySet<number>,
): Promise<ClaimSlot> {
  const claimsPerPeriod = await people.view.Resources.get_long_term_storage_claims_per_period();
  const slots: ClaimSlot[] = [];
  for (let counter = 0; counter < claimsPerPeriod; counter++) {
    if (excluded.has(counter)) continue;
    const context = longTermStorageContext(networkSuffix, period.index, counter);
    slots.push({ counter, context, alias: aliasInContext(person.entropy, context) });
  }
  const spent = await people.query.Resources.SpentLongTermStorageAliases.getValues(
    slots.map((slot) => [periodKey(period.index), bytesToHex(slot.alias)]),
    { at: "best" },
  );
  const unspent = slots.find((_, position) => spent[position] === undefined);
  if (unspent) return unspent;
  const nextPeriod = new Date((period.index + 1) * period.durationSeconds * 1000).toISOString();
  throw new LongTermStorageClaimError(
    `all ${claimsPerPeriod} long-term storage claims of period ${period.index} are spent for this person; the next period starts at ${nextPeriod}`,
    "ClaimsExhausted",
  );
}

export function readPeopleRuntime(metadataV16: Uint8Array): PeopleRuntime {
  const decoded = decAnyMetadata(metadataV16);
  if (decoded.metadata.tag !== "v16") {
    throw new LongTermStorageClaimError(
      `the People runtime serves metadata ${decoded.metadata.tag}, not v16, which lists its transaction-extension pipelines`,
      "Unsupported",
    );
  }
  const unified = unifyMetadata(decoded);
  const extrinsic = decoded.metadata.value.extrinsic;
  const pipelines = extrinsic.signedExtensionsByVersion
    .map(([version, indexes]) => ({ version, entries: indexes.map((index) => extrinsic.signedExtensions[index]) }))
    .sort((left, right) => left.version - right.version);
  const pipeline = pipelines.find((candidate) => candidate.entries.some((entry) => entry.identifier === AUTHORIZER));
  if (!pipeline) {
    throw new LongTermStorageClaimError(`no transaction-extension pipeline of the People runtime contains ${AUTHORIZER}`, "Unsupported");
  }
  const builder = getDynamicBuilder(getLookupFn(unified));
  return {
    pipeline: {
      version: pipeline.version,
      entries: pipeline.entries,
      encode: (typeId, value) => builder.buildDefinition(typeId).enc(value),
    },
    palletIndexes: new Map(unified.pallets.map((pallet) => [pallet.name, pallet.index])),
    viewFunctions: new Set(unified.pallets.flatMap((pallet) => pallet.viewFns.map((view) => `${pallet.name}.${view.name}`))),
  };
}

export function layoutClaimExtensions(pipeline: ClaimPipeline, standard: ExtensionValues["byIdentifier"]): ExtensionValues {
  const byIdentifier: ExtensionValues["byIdentifier"] = {};
  for (const entry of pipeline.entries) {
    if (entry.identifier === AUTHORIZER) continue;
    const known = standard[entry.identifier];
    if (known) {
      byIdentifier[entry.identifier] = known;
      continue;
    }
    try {
      byIdentifier[entry.identifier] = {
        value: pipeline.encode(entry.type, NEUTRAL_EXTENSION_VALUES[entry.identifier]),
        additionalSigned: pipeline.encode(entry.additionalSigned, undefined),
      };
    } catch (error) {
      throw new LongTermStorageClaimError(
        `cannot encode transaction extension ${entry.identifier} of pipeline version ${pipeline.version}`,
        "Unsupported",
        { cause: error },
      );
    }
  }
  return { order: pipeline.entries.map((entry) => entry.identifier), version: pipeline.version, byIdentifier };
}

export function claimProofMessage(callBytes: Uint8Array, pipeline: ClaimPipeline, extensions: ExtensionValues): Uint8Array {
  const authorizerIndex = extensions.order.indexOf(AUTHORIZER);
  return buildImplicationMessage(callBytes, extensions, new Set(extensions.order.slice(0, authorizerIndex + 1)), pipeline.version);
}

export function encodeClaimAuthorization(
  pipeline: ClaimPipeline,
  proof: Uint8Array,
  membership: Pick<RingMembership, "ringIndex" | "revision" | "person">,
): { value: Uint8Array; additionalSigned: Uint8Array } {
  const entry = pipeline.entries.find((candidate) => candidate.identifier === AUTHORIZER)!;
  return {
    value: pipeline.encode(
      entry.type,
      Enum("ClaimLongTermStorage", [proof, membership.ringIndex, membership.revision, Enum(membership.person.collection)]),
    ),
    additionalSigned: pipeline.encode(entry.additionalSigned, undefined),
  };
}

async function buildClaimExtrinsic({
  transaction,
  pipeline,
  membership,
  slot,
  buildRingProof,
  validateProof,
}: {
  transaction: ClaimTransaction;
  pipeline: ClaimPipeline;
  membership: RingMembership;
  slot: ClaimSlot;
  buildRingProof: BuildRingProof;
  validateProof: ValidateProof;
}): Promise<Uint8Array> {
  const captured = await captureExtensions(transaction, { mortality: { mortal: false } }, AUTHORIZER);
  if (!captured) throw new LongTermStorageClaimError("polkadot-api produced no transaction extensions", "Client");
  const callBytes = captured.callData;
  const extensions = layoutClaimExtensions(pipeline, captured.extensions.byIdentifier);
  const message = claimProofMessage(callBytes, pipeline, extensions);
  const members = encodeMembers(membership.members);
  const { proof, alias } = await buildRingProof({ ringExponent: membership.ringExponent, members, context: slot.context, msg: message });
  if (proof.length !== PROOF_BYTES) {
    throw new LongTermStorageClaimError(`ring proof has ${proof.length} bytes, expected ${PROOF_BYTES}`, "Client");
  }
  if (bytesToHex(alias) !== bytesToHex(slot.alias)) {
    throw new LongTermStorageClaimError("the ring proof alias differs from the alias of the claim slot", "Client");
  }
  try {
    validateProof(membership.ringExponent, proof, members, slot.context, message);
  } catch (error) {
    throw new LongTermStorageClaimError("the ring proof does not verify against the ring members", "Client", { cause: error });
  }
  extensions.byIdentifier[AUTHORIZER] = encodeClaimAuthorization(pipeline, proof, membership);
  return buildV5GeneralExtrinsic(callBytes, extensions, pipeline.version);
}

interface FinalizedEvent {
  type: string;
  value?: { type?: string };
}

function submitClaim(client: PolkadotClient, extrinsic: Uint8Array, timeoutMs: number): Promise<{ blockHash: string; allocated: boolean }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let subscription: { unsubscribe: () => void } | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription?.unsubscribe();
      finish();
    };
    const rejected = (message: string, cause?: unknown) => settle(() => reject(new LongTermStorageClaimError(message, "Rejected", { cause })));
    const unconfirmed = (reason: string, cause?: unknown) =>
      settle(() => reject(new LongTermStorageClaimError(`${reason}; ${UNCONFIRMED_CLAIM_ADVICE}`, "Unconfirmed", { cause })));
    const timer = setTimeout(() => unconfirmed(`the People chain reported no result for the claim within ${timeoutMs / 1000} s`), timeoutMs);
    subscription = client.submitAndWatch(extrinsic).subscribe({
      next: (event) => {
        if (event.type === "inBestBlock" && event.ok === false) {
          rejected(`the claim failed in block ${event.block.hash}: ${formatDispatchError(event.dispatchError)}`);
          return;
        }
        if (event.type !== "finalized") return;
        if (!event.ok) {
          rejected(`the claim failed at finalization: ${formatDispatchError(event.dispatchError)}`);
          return;
        }
        const events = event.events as FinalizedEvent[];
        const emitted = (name: string) => events.some((item) => item.type === "Resources" && item.value?.type === name);
        const allocated = emitted("LongTermStorageClaimed");
        if (allocated || emitted("LongTermStorageAllocationFailed")) settle(() => resolve({ blockHash: event.block.hash, allocated }));
        else rejected(`the claim finalized in block ${event.block.hash} without a long-term storage event`);
      },
      error: (error) => {
        const detail = error instanceof Error ? error.message : String(error);
        if ((error as { name?: unknown } | null)?.name === "InvalidTxError") rejected(`the People chain rejected the claim: ${detail}`, error);
        else unconfirmed(`the claim was submitted but the People chain gave no result for it (${detail})`, error);
      },
    });
    if (settled) subscription.unsubscribe();
  });
}

export async function claimInputs(client: PolkadotClient, person: PersonKey, log: (line: string) => void) {
  const people = client.getUnsafeApi() as unknown as PeopleApi;
  const finalized = await client.getFinalizedBlock();
  const runtime = readPeopleRuntime(await client.getMetadata(finalized.hash));
  const [networkSuffix, identifier, period] = await Promise.all([
    people.query.NetworkSuffix.NetworkSuffix.getValue({ at: finalized.hash }),
    readCollectionIdentifier(people, runtime, person.collection, finalized.hash),
    readClaimPeriod(people, finalized.hash),
  ]);
  const checkedViews = await checkContextDerivation(people, runtime, networkSuffix, period.index);
  log(
    checkedViews.length > 0
      ? `Proof context: the derivation matches ${checkedViews.join(" and ")} of the People runtime`
      : "Proof context: the People runtime has no context view function to check the derivation against",
  );
  return { people, finalizedHash: finalized.hash, runtime, networkSuffix, identifier, period };
}

export async function claimantCheck({
  client,
  person,
  log,
  timeoutMs = CLAIMANT_CHECK_TIMEOUT_MS,
}: {
  client: PolkadotClient;
  person: PersonKey;
  log: (line: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  try {
    const position = await withTimeout(async () => {
      const { people, finalizedHash, identifier } = await claimInputs(client, person, log);
      return memberPosition(people, person, identifier, finalizedHash);
    }, timeoutMs, "the People chain read");
    log(`Person: ${person.collection} key ${shortHex(person.memberKey)} is listed (${position.type})`);
    setDeployAttribute("deploy.claim.check", "member");
  } catch (error) {
    if (error instanceof LongTermStorageClaimError && !error.retryable) throw error;
    claimCheckWithoutAnswer(error, log);
  }
}

function claimCheckWithoutAnswer(error: unknown, log: (line: string) => void): void {
  log(`Claim check incomplete (${error instanceof Error ? error.message : String(error)}); a claim reads the People chain again when Bulletin needs one`);
  setDeployAttribute("deploy.claim.check", "unknown");
}

export async function claimLongTermStorage({
  client,
  account,
  person,
  log,
  buildRingProof = makeOneShotBuildRingProof(verifiable.one_shot, person.entropy),
  aliasInContext = verifiable.alias_in_context,
  validateProof = verifiable.validate,
  aliasWait = ALIAS_WAIT,
  resultTimeoutMs = CLAIM_RESULT_TIMEOUT_MS,
}: {
  client: PolkadotClient;
  account: string;
  person: PersonKey;
  log: (line: string) => void;
  buildRingProof?: BuildRingProof;
  aliasInContext?: AliasInContext;
  validateProof?: ValidateProof;
  aliasWait?: { timeoutMs: number; pollMs: number };
  resultTimeoutMs?: number;
}): Promise<LongTermStorageClaimResult> {
  const { people, finalizedHash, runtime, networkSuffix, identifier, period } = await claimInputs(client, person, log);
  const membership = await findRingMembership(people, person, identifier, finalizedHash);
  log(
    `Person: ${person.collection} key ${shortHex(person.memberKey)} in ring ${membership.ringIndex} ` +
      `(revision ${membership.revision}, ${membership.members.length} members)`,
  );
  const excluded = new Set<number>();
  const unusableCounters: string[] = [];
  for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt++) {
    const slot = await findClaimSlot(people, person, networkSuffix, period, aliasInContext, excluded);
    log(`Claiming long-term storage: period ${period.index}, counter ${slot.counter}, for ${account}`);
    const transaction = people.tx.Resources.claim_long_term_storage({ period: period.index, counter: slot.counter, account_id: account });
    const extrinsic = await buildClaimExtrinsic({
      transaction,
      pipeline: runtime.pipeline,
      membership,
      slot,
      buildRingProof,
      validateProof,
    });
    setDeployAttribute("deploy.claim.submissions", attempt);
    excluded.add(slot.counter);
    let submission: Awaited<ReturnType<typeof submitClaim>>;
    try {
      submission = await submitClaim(client, extrinsic, resultTimeoutMs);
    } catch (error) {
      const rejected = error instanceof LongTermStorageClaimError && error.kind === "Rejected";
      if (!rejected || !(await aliasSpentWithin(people, period.index, slot.alias, aliasWait))) throw error;
      log(`Claim counter ${slot.counter} was taken by another claim of this person at the same time; trying the next counter`);
      unusableCounters.push(`counter ${slot.counter}: taken by another claim`);
      continue;
    }
    if (submission.allocated) {
      log(`Claim finalized in block ${submission.blockHash}: the People chain sent the authorization to Bulletin`);
      setDeployAttribute("deploy.claim.counter", slot.counter);
      return { counter: slot.counter, blockHash: submission.blockHash };
    }
    log(`Claim counter ${slot.counter} was spent but the allocation on Bulletin failed; trying the next counter`);
    unusableCounters.push(`counter ${slot.counter}: allocation on Bulletin failed`);
  }
  throw new LongTermStorageClaimError(
    `${CLAIM_ATTEMPTS} claim attempts gave no authorization (${unusableCounters.join("; ")})`,
    "AllocationFailed",
  );
}

type PeopleChainConnection = (stack: Stack) => Promise<Pick<PeopleClientResult, "client" | "disconnect">>;

export async function claimantCheckOnPeopleChain(
  claimant: LongTermStorageClaimant,
  log: (line: string) => void,
  connect: PeopleChainConnection = connectPeopleClient,
): Promise<void> {
  setDeployAttribute("deploy.claim.collection", claimant.collection);
  const person = personKeyFromEntropy(claimant.personRingVrfEntropy, claimant.collection);
  let people: Awaited<ReturnType<PeopleChainConnection>>;
  try {
    people = await connect(claimant.stack);
  } catch (error) {
    if (error instanceof NonRetryableError) throw error;
    return claimCheckWithoutAnswer(error, log);
  }
  try {
    await claimantCheck({ client: people.client, person, log });
  } finally {
    people.disconnect();
  }
}

export async function claimLongTermStorageOnPeopleChain(claimant: LongTermStorageClaimant, account: string, log: (line: string) => void): Promise<void> {
  const person = personKeyFromEntropy(claimant.personRingVrfEntropy, claimant.collection);
  const people = await connectPeopleClient(claimant.stack);
  try {
    await claimLongTermStorage({ client: people.client, account, person, log });
  } finally {
    people.disconnect();
  }
}
