import { Enum } from "polkadot-api";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as verifiable from "verifiablejs/nodejs";
import { deriveRootSigner } from "../dist/deploy.js";
import { DEFAULT_MNEMONIC, formatDispatchError } from "../dist/dotns.js";
import { formatPasBalance, isAutoReauthorizeAllowed } from "../dist/pool.js";
import { DEFAULT_STACK_ID, loadStack } from "../dist/stacks.js";
import { connectPeopleClient } from "../dist/personhood/people-client.js";
import { bytesToHex, concatBytes } from "../dist/personhood/encoding.js";
import * as claim from "../dist/personhood/long-term-storage.js";
import { e2eDevPerson, E2E_PERSON_ACCOUNT_PATH } from "./lib/e2e-dev-person.mjs";
import { submitWatched } from "./lib/submit-watched.mjs";
import { DEV_PERSON_VERIFICATION_MARKER, formatSummaryLine } from "./lib/summary-line.mjs";

const REGISTRATION_MESSAGE_PREFIX = new TextEncoder().encode("pop:people-lite:register using");
const PEOPLE_TX_OPTIONS = { customSignedExtensions: { VerifyMultiSignature: { value: Enum("Disabled") } } };
const TRANSACTION_FEE_FACTOR = 2n;
const STATE_POLL_MS = 6_000;
const DEFAULT_WAIT_MINUTES = 10;
const FUNDER_PATH = "//Alice";
const AT_BEST = { at: "best" };

export function registrationMessage(account, memberKey) {
  return concatBytes(REGISTRATION_MESSAGE_PREFIX, account, memberKey);
}

export function registrationFunding({ balance, fee, existentialDeposit, transactionFee }) {
  const target = fee + existentialDeposit + TRANSACTION_FEE_FACTOR * transactionFee;
  return balance >= target ? 0n : target - balance;
}

export function simulatedRegistrationFee(events, { candidate, pot }) {
  const dispatched = events.find((event) => event.type === "Utility" && event.value.type === "DispatchedAs");
  if (!dispatched) throw new Error("the dry run of the registration emitted no Utility.DispatchedAs event");
  const { result } = dispatched.value.value;
  if (!result.success) throw new Error(`the People chain rejects the registration in a dry run: ${formatDispatchError(result.value)}`);
  const transfer = events.find(
    (event) => event.type === "Balances" && event.value.type === "Transfer" && event.value.value.from === candidate && event.value.value.to === pot,
  );
  if (!transfer) throw new Error("the dry run of the registration emitted no fee transfer to the PeopleLite pot");
  return transfer.value.value.amount;
}

export function waitingProblem({ detail, onboardingSize }) {
  return `${detail}; the collection onboards keys in groups of at least ${onboardingSize} (Members.OnboardingSize); run again later`;
}

export async function devPersonState(findMembership) {
  try {
    const { ringIndex } = await findMembership();
    return { state: "usable", ok: true, ringIndex };
  } catch (error) {
    if (error.kind === "NotAPerson") return { state: "absent", ok: false };
    if (error.kind === "NotInRing") return { state: "waiting for a ring", ok: false, detail: error.message };
    throw error;
  }
}

export function summarizeDevPerson({ env, product, memberKey, account, state, ok, ringIndex, problems = [] }) {
  return { env, product, memberKey, account, state, ok, ringIndex, problems };
}

const freeBalance = async (api, address) => (await api.query.System.Account.getValue(address, AT_BEST)).data.free;

function registrationCall(api, person, candidate) {
  const message = registrationMessage(candidate.signer.publicKey, person.memberKey);
  const proof = verifiable.sign(person.entropy, message);
  if (!verifiable.verify_signature(proof, message, person.memberKey)) {
    throw new Error("the proof of ownership does not verify against the dev person key");
  }
  return api.tx.PeopleLite.register_with_fee({
    ring_vrf_key: bytesToHex(person.memberKey),
    proof_of_ownership: bytesToHex(proof),
    consumer_registration: undefined,
  });
}

function fundingTransfer(api, candidate, amount) {
  return api.tx.Balances.transfer_keep_alive({ dest: Enum("Id", candidate.ss58), value: amount });
}

async function simulatedFee(api, registration, candidate, balance) {
  const simulation = api.tx.Utility.batch_all({
    calls: [
      api.tx.Balances.force_set_balance({ who: Enum("Id", candidate.ss58), new_free: balance }).decodedCall,
      api.tx.Utility.dispatch_as({ as_origin: Enum("system", Enum("Signed", candidate.ss58)), call: registration.decodedCall }).decodedCall,
    ],
  });
  const [xcmVersion, pot] = await Promise.all([api.query.PolkadotXcm.SafeXcmVersion.getValue(), api.constants.PeopleLite.lite_people_pot_id()]);
  const outcome = await api.apis.DryRunApi.dry_run_call(Enum("system", Enum("Root")), simulation.decodedCall, xcmVersion);
  if (!outcome.success || !outcome.value.execution_result.success) {
    const cause = outcome.success ? outcome.value.execution_result.value.error : outcome.value;
    throw new Error(`the People chain cannot dry-run the registration: ${formatDispatchError(cause)}`);
  }
  return simulatedRegistrationFee(outcome.value.emitted_events, { candidate: candidate.ss58, pot });
}

async function registrationPlan({ api, person, candidate, funder }) {
  const registration = registrationCall(api, person, candidate);
  const funderBalance = await freeBalance(api, funder.ss58);
  const [fee, existentialDeposit, transactionFee, balance] = await Promise.all([
    simulatedFee(api, registration, candidate, funderBalance),
    api.constants.Balances.ExistentialDeposit(),
    registration.getEstimatedFees(candidate.signer, PEOPLE_TX_OPTIONS),
    freeBalance(api, candidate.ss58),
  ]);
  const funding = registrationFunding({ balance, fee, existentialDeposit, transactionFee });
  if (funderBalance <= funding) {
    throw new Error(`${FUNDER_PATH} has ${formatPasBalance(funderBalance)} PAS on the People chain; the registration needs ${formatPasBalance(funding)} PAS from it`);
  }
  return { registration, fee, funding };
}

async function signRegistration({ api, person, candidate, funder }) {
  const { fee, funding } = await registrationPlan({ api, person, candidate, funder });
  if (funding > 0n) await fundingTransfer(api, candidate, funding).create(funder.signer, PEOPLE_TX_OPTIONS);
  console.log(`  registration: the People chain accepts it in a dry run; fee ${formatPasBalance(fee)} PAS, ${formatPasBalance(funding)} PAS from ${FUNDER_PATH}`);
}

async function registerDevPerson({ api, person, candidate, funder }) {
  const { registration, fee, funding } = await registrationPlan({ api, person, candidate, funder });
  if (funding > 0n) {
    console.log(`  funding ${formatPasBalance(funding)} PAS from ${FUNDER_PATH} to ${candidate.ss58}`);
    await submitWatched(fundingTransfer(api, candidate, funding), funder.signer, "Balances.transfer_keep_alive", PEOPLE_TX_OPTIONS);
  }
  console.log(`  registering member key ${bytesToHex(person.memberKey)} as ${candidate.ss58} (fee ${formatPasBalance(fee)} PAS)`);
  await submitWatched(registration, candidate.signer, "PeopleLite.register_with_fee", PEOPLE_TX_OPTIONS);
}

async function waitForUsable(read, deadline) {
  let current = await read();
  while (!current.ok && Date.now() + STATE_POLL_MS < deadline) {
    console.log(`  dev person ${current.state}; checking again in ${STATE_POLL_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, STATE_POLL_MS));
    current = await read();
  }
  return current;
}

async function main(argv) {
  let envId = process.env.PAD_ENV ?? DEFAULT_STACK_ID;
  let checkOnly = false;
  let waitMinutes = DEFAULT_WAIT_MINUTES;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--env") envId = argv[++i];
    else if (argv[i] === "--check") checkOnly = true;
    else if (argv[i] === "--wait-minutes") waitMinutes = Number(argv[++i]);
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node tools/setup-e2e-dev-person.mjs [--env <id>] [--check] [--wait-minutes <n>]");
      return 0;
    } else {
      console.error(`Unknown argument: ${argv[i]}`);
      return 2;
    }
  }
  let stack;
  try {
    stack = await loadStack({ env: envId });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const candidate = deriveRootSigner(DEFAULT_MNEMONIC, E2E_PERSON_ACCOUNT_PATH);
  const funder = deriveRootSigner(DEFAULT_MNEMONIC, FUNDER_PATH);
  const people = await connectPeopleClient(stack);
  try {
    const api = people.unsafeApi;
    const { product, person } = await e2eDevPerson(api);
    console.log(`Environment:  ${envId}`);
    const { identifier } = await claim.claimInputs(people.client, person, (line) => console.log(line));
    const read = () =>
      devPersonState(async () => claim.findRingMembership(api, person, identifier, (await people.client.getFinalizedBlock()).hash));
    console.log(`Dev person:   ${bytesToHex(person.memberKey)} (LitePeople, product ${product})`);
    console.log(`Account:      ${candidate.ss58} (${E2E_PERSON_ACCOUNT_PATH} of the dev phrase)`);
    const problems = [];
    let current = await read();
    console.log(`State:        ${current.state}`);
    if (current.state === "absent" && checkOnly) {
      await signRegistration({ api, person, candidate, funder });
      problems.push("not registered; run without --check to register");
    } else if (current.state === "absent" && !isAutoReauthorizeAllowed(stack)) {
      problems.push(`${envId} is not a testnet with automatic authorization; the tool registers only there`);
    } else if (current.state === "absent") {
      await registerDevPerson({ api, person, candidate, funder });
    }
    if (!checkOnly && !current.ok && problems.length === 0) current = await waitForUsable(read, Date.now() + waitMinutes * 60_000);
    if (current.detail) {
      problems.push(waitingProblem({ detail: current.detail, onboardingSize: await api.query.Members.OnboardingSize.getValue(identifier) }));
    }
    const summary = summarizeDevPerson({ env: envId, product, memberKey: bytesToHex(person.memberKey), account: candidate.ss58, ...current, problems });
    console.log(`\n${formatSummaryLine(DEV_PERSON_VERIFICATION_MARKER, summary)}`);
    return summary.ok ? 0 : 1;
  } finally {
    people.disconnect();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(`\n✗ ${error.message ?? error}`); process.exit(1); },
  );
}
