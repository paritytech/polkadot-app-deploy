# polkadot-app-deploy

> [!WARNING]
> The following is a prototype, reference implementation, and proof-of-concept. This open source code is provided for research, experimentation, and developer education only. This code has not been audited, is actively experimental, and may contain bugs, vulnerabilities, or incomplete features. Use at your own risk.

Deploy a static web app to the [Polkadot Bulletin Chain](https://github.com/paritytech/polkadot-bulletin-chain) and serve it under a human-readable `.dot` name — from one command. Names are resolved through DotNS, Polkadot's on-chain naming system.

It targets Polkadot **testnets** (default: `paseo-next-v2`). This is reference tooling for putting a static site on-chain, not a managed hosting service — you run the deploys yourself, and there is no server or account to sign up for.

[![npm](https://img.shields.io/npm/v/polkadot-app-deploy)](https://www.npmjs.com/package/polkadot-app-deploy)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)

## Features

- **On-chain static hosting** — Upload a built site (any framework, or plain HTML) to the Bulletin Chain and address it by a `.dot` name. No web server to run.
- **Mobile-wallet signing** — `login` once by scanning a QR with your Polkadot wallet; deploy with no mnemonic stored on disk.
- **Zero-signature testnet deploys** — a local worker registers the name and uploads the content, then transfers ownership to your signed-in account — no wallet taps in the default testnet flow.
- **Incremental uploads** — re-deploys only push the content chunks that changed, so updates are fast and cheap.
- **No native dependency required** — `--js-merkle` does content addressing in pure JavaScript; the IPFS Kubo binary is optional, not required.
- **Built-in networks** — Trinity stack presets selectable with `--env`; any other stack with `--stack`.
- **Telemetry off by default** — opt-in only, and honors the `DO_NOT_TRACK` convention.

## Install

```sh
npm install -g @parity/polkadot-app-deploy
```

Installs two commands: **`polkadot-app-deploy`** (and its alias **`pad`**) for deploying, and **`polkadot-app-bootstrap`** (alias **`pad-bootstrap`**) for operator setup.

Requires **Node.js ≥ 22**. Content addressing uses the IPFS [Kubo](https://docs.ipfs.tech/install/) binary if it's on your `PATH`; otherwise pass `--js-merkle` to run it in pure JavaScript with no native dependency.

## Quick start

```sh
# Build your app, then deploy:
polkadot-app-deploy ./dist my-app.paseo
# or using the short alias:
pad ./dist my-app.paseo
```

Once it finishes, your site is served at `https://my-app.paseo.li`.

The name's TLD is per-environment — `paseo-next-v2` (today's default) roots names under `.paseo`; run `--list-environments` to see what another environment uses.

New here? **[DEPLOYMENT.md](DEPLOYMENT.md)** walks you from prerequisites to a viewable app, step by step — including how to acquire a `.dot` name, what authorization a network requires (the raw "not authorized" chain error is a common first-run trap), and where a deployed site is viewable.

## Signing with a mobile wallet

Sign in once with your mobile Polkadot wallet — no mnemonic on disk:

```sh
polkadot-app-deploy login    # Scan the QR code with your Polkadot wallet app
polkadot-app-deploy whoami   # Show the currently signed-in address
polkadot-app-deploy logout   # Sign out and clear the session
```

After `login`, subsequent deploys hand the name to your signed-in account with **zero mobile signatures** (testnet): a local worker (the default dev account, or your `--mnemonic`) registers the name and uploads the content, then transfers ownership to your signed-in address as the final step. Pass `--no-transfer-to-signedin-user` to sign every DotNS transaction with your mobile session instead.

When a transaction does need your phone, the CLI prompts `Press Y when ready` and discloses how long you have to approve. It requires an explicit `y`/`yes` — a bare Enter no longer counts as confirmation, so a scripted flow that pipes a newline to auto-confirm will stop working and must send `y` explicitly. If your phone doesn't respond within that window, the CLI re-prompts (up to 3 times) instead of failing the run outright.

If a deploy's content lands but the final transfer fails, hand the name over separately — this also works for a subname you own the parent of (e.g. `app.my-app.paseo`):

```sh
polkadot-app-deploy transfer my-app.paseo              # → the signed-in account
polkadot-app-deploy transfer my-app.paseo --to 0x...   # → an explicit recipient
```

`--to` refuses the zero address rather than silently burning the name.

## Options

Run `polkadot-app-deploy --help` for the full option reference.

Key options:

| Option | Description |
|--------|-------------|
| `--env <id>` | Built-in stack id or alias (default: `paseo-next-v2`). Run `--list-environments` to see available IDs. |
| `--stack <link\|url\|file>` | Deploy to a stack that is not built in: a `polkadotapp://stack` link, a descriptor URL or a descriptor file. Cannot be combined with `--env`. |
| `--mnemonic "..."` | DotNS owner mnemonic (or set `MNEMONIC`, then `DOTNS_MNEMONIC`). Alternative to session signing. |
| `--claim-long-term-storage <full\|lite>` | When the storage account has no unexpired Bulletin authorization, claim a long-term storage slot on the People chain as a full or lite person and wait for the authorization. Requires `PERSON_RING_VRF_ENTROPY` and `--mnemonic`. See [Long-term storage claims](#long-term-storage-claims). |
| `--no-transfer-to-signedin-user` | When signed in, sign every DotNS tx with your mobile session instead of the default register-as-worker-then-hand-over flow. |
| `--to <0xH160>` | Recipient address for the `transfer` subcommand. Defaults to the signed-in account; the zero address is refused. |
| `--js-merkle` | Use pure-JS merkleization (no IPFS Kubo binary required). |
| `--no-manifest`, `--content-only` | Skip manifest publishing even when a `polkadot-app-deploy.config.*` is discoverable — plain content deploy. |
| `--config <path>` | Explicit path to `polkadot-app-deploy.config.ts` for product deploys. See [`docs/product-manifest.md`](docs/product-manifest.md). |
| `--tag "..."` | Label the deploy in telemetry. |
| `--version` | Print the installed version and exit. |

Subcommands: `login`, `logout`, `whoami` (session management, above) and `transfer <domain.dot>` (hand a name you registered to the signed-in account or `--to`).

## Long-term storage claims

A person registered on the People chain can claim long-term storage for any account: the People
chain checks an anonymous ring-VRF proof of membership and sends `authorize_account` for that
account to Bulletin. With `--claim-long-term-storage`, polkadot-app-deploy does this itself when the
storage account has no unexpired Bulletin authorization.

The flag is for a deploy that signs with a key of its own, for example in CI. It is not for a
deploy that signs through `login`: the Polkadot App authorizes the storage account of a login
session.

### Storage account

The claim authorizes the account that signs the Bulletin `store` transactions: the account of
`--mnemonic` (with `--derivation-path` if set) or the product account of `--product-name`. The flag
does not change which account signs.

The flag requires `--mnemonic` (or `MNEMONIC`) and stops without it. A run with the flag does not
use a pool account, the login session or the testnet auto-authorization, so the claim is the only
source of the authorization. That holds for the content upload and for the manifest phase of a
deploy with a product config.

A claim makes the storage account public together with the claimer's collection (full or lite
person) and ring.

### Person key

The proof requires the ring-VRF key of the person. The flag reads the entropy of that key from
the `PERSON_RING_VRF_ENTROPY` environment variable:

```sh
PERSON_RING_VRF_ENTROPY=0x... MNEMONIC="..." polkadot-app-deploy ./dist my-app.dot --claim-long-term-storage lite
```

`PERSON_RING_VRF_ENTROPY` is the 32-byte entropy of the ring-VRF (Bandersnatch) key that the
person registered on the People chain, in hex with an optional `0x` prefix. It is the seed that
the ring-VRF library expands into the secret key (the input of `member_from_entropy`), not the
expanded key. The software that registered the person has the value. For a key of the RFC-0022
scheme it is the ring-VRF entropy of the product `peopl.<network>` at index 0 (full person) or
index 1 (lite person). It is not the ring-VRF domain entropy of that product and not the entropy
of the recovery phrase.

The flag's value is the collection of the key: `full` for a full person (the People collection)
or `lite` for a lite person (the LitePeople collection). The deploy computes the member key from
the entropy, looks it up in that collection only, and claims with that collection. The mnemonic of
the deploy only signs and can belong to any account.

### Check at the start of a run

Every run with the flag checks the key on the People chain before it connects to Bulletin: the
claim's transaction extensions (metadata v16), the ring-VRF context derivation (compared with the
runtime's `Resources.notification_context_for` and `Resources.stmt_store_slot_context_for` view
functions), the collection, and that the collection lists the key. A key that the collection does
not list stops the run with exit code 78, also while the storage account still has an
authorization. So a wrong value shows on the first run, not when a claim is due.

A wrong value has the same form as a right one: a domain entropy, a recovery-phrase entropy, an
expanded key, or the key of the other collection. The lookup is the only check that can find it.
If the People chain cannot be read, the run continues; a claim reads it again when one is due.

Whoever has the value can act as this person on the People chain, so store it like a mnemonic.
It is one key: it does not give access to an account, and the full and the lite membership of
one recovery phrase have different keys.

### Steps of a claim

1. It reads the proof inputs from the People chain: the network suffix
   (`NetworkSuffix.NetworkSuffix`), the collection identifier (`Members.IdentifiersOf` of the
   `People` or `PeopleLite` pallet), the ring (`Members`), the period (`Timestamp.Now`,
   `Resources.LongTermStoragePeriodDuration`), the claims per period and the spent aliases
   (`Resources`), and the transaction extensions (metadata v16). It checks the context derivation
   again before it builds a proof.
2. It claims a slot of the current 14-day period (`Resources.claim_long_term_storage`, an
   unsigned transaction carrying the proof) for the storage account. If another claim of the same
   person takes the same slot at the same moment, for example a second CI run with the same
   `PERSON_RING_VRF_ENTROPY`, it claims the next slot. It waits up to 3 minutes for the finalized
   result. Without one, because the People chain does not finalize or the connection fails, the
   run stops and claims no other slot: the claim it sent may still be included.
3. It waits up to 5 minutes for the authorization on Bulletin, then uploads.

An account with an unexpired authorization claims nothing. A claim on an unexpired authorization
would add allowance without moving its expiry, so claims happen only once the authorization is
missing or expired; each one starts a fresh authorization window.

Failures: a flag value other than `full` or `lite`, a missing or malformed
`PERSON_RING_VRF_ENTROPY`, a run without `--mnemonic`, or a key that the collection
does not list exits with code 78. A key still waiting for a ring, a spent period, a claim without
a result in time, or an authorization that has not arrived yet exits with code 1; run again
later. The next run reads the authorization first and claims only if it is still missing.

## Environments

polkadot-app-deploy ships with built-in Trinity stacks: `preview` (aliases `previewnet`, `ppn`), `paseo-next-v2` (default, a Polkadot testnet), `pcf-devnet` (alias `PCF-devnet`) and `polkadot` (mainnet: no auto-authorize, no top-ups, no dev defaults). Each run fetches the selected stack's published descriptor and falls back to the shipped copy with a warning. Use `--list-environments` to print the table. To deploy to any other stack, such as a fork or a local stack, pass `--stack ./my-stack.json` (or a descriptor URL or `polkadotapp://stack` link, or set `PAD_STACK`). For what a starting account needs on a given network — funding, a `.dot` name, authorization — see **[DEPLOYMENT.md](DEPLOYMENT.md)**.

## Build from source

```sh
git clone https://github.com/paritytech/polkadot-app-deploy
cd polkadot-app-deploy
npm ci
npm run build
npm test          # offline unit tests
```

This produces the same `polkadot-app-deploy` CLI in `bin/`. See [`docs/testing.md`](docs/testing.md) for the live-testnet E2E suite.

## Releases

Releases use a two-stage flow: a release candidate is validated by the end-to-end test matrix against a live testnet, then the byte-identical source is published to npm under the stable version. Once Trusted Publishing is enabled, npm provenance will let you verify that a published release was built from this repository.

## Telemetry

Deploy telemetry (Sentry) is **off by default** and strictly opt-in. It activates only if you explicitly set `PAD_TELEMETRY=1`. Set `PAD_TELEMETRY=0` — or the cross-tool `DO_NOT_TRACK=1` — to force it off. Any Sentry DSN baked into the package is a public project identifier, not a secret — it grants no access to collected data.

Separately from telemetry, the CLI checks the npm registry for the minimum supported version. Set `PAD_UPDATE_CHECK=0` to disable that check.

## Contributing

Issues and pull requests are welcome on the GitHub repository. Releases are cut by the maintainers.

## Security

> [!WARNING]
> The following is a prototype, reference implementation, and proof-of-concept. This open source code is provided for research, experimentation, and developer education only. This code has not been audited, is actively experimental, and may contain bugs, vulnerabilities, or incomplete features. Use at your own risk.

This repository contains reference and proof-of-concept code. Unless a specific release states otherwise, it has **not** received a full security audit. Use in production or production-like deployments should only follow an independent security review of the relevant code, configuration, generated output, and deployment environment.

Before deploying this for real use cases, you are responsible for:

- Reviewing the code yourself — we publish a reference, not a hardened production build.
- Checking that the dependencies are up to date and free of known vulnerabilities.
- Securing your own fork or deployment environment (keys, secrets, network configuration).
- Tracking the latest tagged release for security fixes; older releases are not backported (exceptions might apply).

Do **not** open a public issue for a suspected vulnerability. Follow Parity's responsible-disclosure process (`SECURITY.md`, inherited org-wide from [`paritytech/.github`](https://github.com/paritytech/.github/blob/main/SECURITY.md)) and email **security@parity.io**. For Parity's Bug Bounty programme, see https://parity.io/bug-bounty.

## License

[GPL-3.0-or-later](LICENSE). Versions up to and including 0.8.3 were published under Apache-2.0; the license changed to GPL-3.0-or-later ahead of the project being open-sourced.
