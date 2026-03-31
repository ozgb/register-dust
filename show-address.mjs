import * as ledger from '@midnight-ntwrk/ledger-v8';
import { AccountKey, HDWallet, Roles } from '@midnight-ntwrk/wallet-sdk-hd';
import {
  MidnightBech32m,
  UnshieldedAddress,
  ShieldedAddress,
  DustAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
} from '@midnight-ntwrk/wallet-sdk-address-format';
import { Buffer } from 'buffer';
import { readFileSync } from 'fs';
import { parseArgs } from 'util';

const { values } = parseArgs({
  options: {
    network: { type: 'string', short: 'n', default: 'preview' },
    seed: { type: 'string', short: 's' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(`show-address - Display Midnight wallet addresses derived from a seed

Usage:
  node show-address.mjs --seed <path> [--network preview|preprod]

Options:
  -s, --seed <path>      Path to file containing hex-encoded wallet seed (required)
  -n, --network <name>   Target network: "preview" or "preprod" (default: preview)
  -h, --help             Show this help message

Prints unshielded (NIGHT), shielded, and dust addresses in bech32m format.`);
  process.exit(0);
}

const network = values.network;
if (network !== 'preview' && network !== 'preprod') {
  console.error(`Invalid network "${network}". Must be "preview" or "preprod".`);
  process.exit(1);
}

if (!values.seed) {
  console.error('Usage: node show-address.mjs --seed <path-to-seed-file> [--network preview|preprod]');
  process.exit(1);
}

const seedHex = readFileSync(values.seed, 'utf-8').trim();
const seed = Buffer.from(seedHex, 'hex');

function deriveRoleKey(accountKey, role, addressIndex = 0) {
  const result = accountKey.selectRole(role).deriveKeyAt(addressIndex);
  if (result.type === 'keyDerived') {
    return Buffer.from(result.key);
  }
  return deriveRoleKey(accountKey, role, addressIndex + 1);
}

const hdWallet = HDWallet.fromSeed(seed);
if (hdWallet.type !== 'seedOk') {
  throw new Error('Failed to derive keys from seed');
}

const account = hdWallet.hdWallet.selectAccount(0);
const shieldedSeed = deriveRoleKey(account, Roles.Zswap);
const dustSeed = deriveRoleKey(account, Roles.Dust);
const unshieldedKey = deriveRoleKey(account, Roles.NightExternal);
hdWallet.hdWallet.clear();
seed.fill(0);

// Unshielded address
const verifyingKey = ledger.signatureVerifyingKey(unshieldedKey.toString('hex'));
const unshieldedAddress = new UnshieldedAddress(
  Buffer.from(ledger.addressFromKey(verifyingKey), 'hex'),
);
const unshieldedBech32m = MidnightBech32m.encode(network, unshieldedAddress).toString();

// Shielded address
const shieldedKeys = ledger.ZswapSecretKeys.fromSeed(shieldedSeed);
const shieldedAddress = new ShieldedAddress(
  new ShieldedCoinPublicKey(Buffer.from(shieldedKeys.coinPublicKey, 'hex')),
  new ShieldedEncryptionPublicKey(Buffer.from(shieldedKeys.encryptionPublicKey, 'hex')),
);
const shieldedBech32m = MidnightBech32m.encode(network, shieldedAddress).toString();

// Dust address
const dustSecretKey = ledger.DustSecretKey.fromSeed(dustSeed);
const dustAddress = new DustAddress(dustSecretKey.publicKey);
const dustBech32m = MidnightBech32m.encode(network, dustAddress).toString();

console.log(`Network:     ${network}`);
console.log(`Unshielded:  ${unshieldedBech32m}`);
console.log(`Shielded:    ${shieldedBech32m}`);
console.log(`Dust:        ${dustBech32m}`);
