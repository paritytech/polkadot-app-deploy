import { mnemonicToEntropy } from "@polkadot-labs/hdkd-helpers";
import { DEFAULT_MNEMONIC } from "../../dist/dotns.js";
import { blake2b256Keyed } from "../../dist/personhood/hashing.js";
import { personKeyFromEntropy, personhoodProduct } from "../../dist/personhood/long-term-storage.js";
import { productChainCode } from "../../dist/product-account.js";

export const E2E_PERSON_JUNCTION = "bulletin-deploy-e2e";
export const E2E_PERSON_ACCOUNT_PATH = "//e2e-person";
export const E2E_PERSON_COLLECTION = "lite";

const RING_VRF_ROOT_KEY = new TextEncoder().encode("ring-vrf");

export function e2eDevPersonEntropy(product) {
  const ringVrfRoot = blake2b256Keyed(mnemonicToEntropy(DEFAULT_MNEMONIC), RING_VRF_ROOT_KEY);
  const domainEntropy = blake2b256Keyed(ringVrfRoot, productChainCode(product));
  return blake2b256Keyed(domainEntropy, productChainCode(E2E_PERSON_JUNCTION));
}

export async function e2eDevPerson(peopleApi) {
  const product = personhoodProduct(await peopleApi.query.NetworkSuffix.NetworkSuffix.getValue());
  return { product, person: personKeyFromEntropy(e2eDevPersonEntropy(product), E2E_PERSON_COLLECTION) };
}
