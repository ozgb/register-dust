import * as ledger from '@midnight-ntwrk/ledger-v8';
import { AccountKey, HDWallet, Roles } from '@midnight-ntwrk/wallet-sdk-hd';
import { DustWallet } from '@midnight-ntwrk/wallet-sdk-dust-wallet';
import { WalletFacade } from '@midnight-ntwrk/wallet-sdk-facade';
import { ShieldedWallet } from '@midnight-ntwrk/wallet-sdk-shielded';
import {
  createKeystore,
  InMemoryTransactionHistoryStorage,
  PublicKey,
  UnshieldedWallet,
} from '@midnight-ntwrk/wallet-sdk-unshielded-wallet';
import { Buffer } from 'buffer';
import { readFileSync } from 'fs';
import { parseArgs } from 'util';

// --- CLI ---

const { values } = parseArgs({
  options: {
    network: { type: 'string', short: 'n', default: 'preview' },
    seed: { type: 'string', short: 's' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(`wallet-status - Show wallet balances and dust registration status

Usage:
  node wallet-status.mjs --seed <path> [--network preview|preprod]

Options:
  -s, --seed <path>      Path to file containing hex-encoded wallet seed (required)
  -n, --network <name>   Target network: "preview" or "preprod" (default: preview)
  -h, --help             Show this help message`);
  process.exit(0);
}

const network = values.network;
if (network !== 'preview' && network !== 'preprod') {
  console.error(`Invalid network "${network}". Must be "preview" or "preprod".`);
  process.exit(1);
}

if (!values.seed) {
  console.error('Usage: node wallet-status.mjs --seed <path-to-seed-file> [--network preview|preprod]');
  process.exit(1);
}

const seedHex = readFileSync(values.seed, 'utf-8').trim();
const seed = Buffer.from(seedHex, 'hex');

// --- Network config ---

const NETWORKS = {
  preview: {
    networkId: 'preview',
    relayURL: new URL('wss://rpc.preview.midnight.network'),
    indexerHttpUrl: 'https://indexer.preview.midnight.network/api/v4/graphql',
    indexerWsUrl: 'wss://indexer.preview.midnight.network/api/v4/graphql/ws',
  },
  preprod: {
    networkId: 'preprod',
    relayURL: new URL('wss://rpc.preprod.midnight.network'),
    indexerHttpUrl: 'https://indexer.preprod.midnight.network/api/v4/graphql',
    indexerWsUrl: 'wss://indexer.preprod.midnight.network/api/v4/graphql/ws',
  },
};

const net = NETWORKS[network];

const configuration = {
  networkId: net.networkId,
  costParameters: { feeBlocksMargin: 5 },
  relayURL: net.relayURL,
  provingServerUrl: new URL('http://localhost:6300'),
  indexerClientConnection: {
    indexerHttpUrl: net.indexerHttpUrl,
    indexerWsUrl: net.indexerWsUrl,
  },
  txHistoryStorage: new InMemoryTransactionHistoryStorage(),
};

// --- Key derivation ---

function deriveRoleKey(accountKey, role, addressIndex = 0) {
  const result = accountKey.selectRole(role).deriveKeyAt(addressIndex);
  if (result.type === 'keyDerived') {
    return Buffer.from(result.key);
  }
  return deriveRoleKey(accountKey, role, addressIndex + 1);
}

function deriveAllKeys(seed) {
  const hdWallet = HDWallet.fromSeed(seed);
  if (hdWallet.type !== 'seedOk') {
    throw new Error('Failed to derive keys from seed');
  }

  const account = hdWallet.hdWallet.selectAccount(0);
  const shieldedSeed = deriveRoleKey(account, Roles.Zswap);
  const dustSeed = deriveRoleKey(account, Roles.Dust);
  const unshieldedKey = deriveRoleKey(account, Roles.NightExternal);

  hdWallet.hdWallet.clear();

  return {
    shielded: { seed: shieldedSeed, keys: ledger.ZswapSecretKeys.fromSeed(shieldedSeed) },
    dust: { seed: dustSeed, key: ledger.DustSecretKey.fromSeed(dustSeed) },
    unshielded: unshieldedKey,
  };
}

// --- Main ---

async function main() {
  console.log(`Network: ${network}`);
  console.log('Deriving keys...');

  const derivedKeys = deriveAllKeys(seed);
  seed.fill(0);

  const unshieldedKeystore = createKeystore(derivedKeys.unshielded, configuration.networkId);

  console.log('Initializing wallet...');

  const wallet = await WalletFacade.init({
    configuration,
    shielded: (config) =>
      ShieldedWallet(config).startWithSecretKeys(derivedKeys.shielded.keys),
    unshielded: (config) =>
      UnshieldedWallet(config).startWithPublicKey(
        PublicKey.fromKeyStore(unshieldedKeystore),
      ),
    dust: (config) =>
      DustWallet(config).startWithSecretKey(
        derivedKeys.dust.key,
        ledger.LedgerParameters.initialParameters().dust,
      ),
  });

  await wallet.start(derivedKeys.shielded.keys, derivedKeys.dust.key);

  console.log('Syncing...');
  const subscription = wallet.state().subscribe((state) => {
    const progress = state.progress;
    if (progress) {
      const pct = progress.total > 0
        ? ((progress.current / progress.total) * 100).toFixed(1)
        : '0.0';
      process.stdout.write(`\rSync: ${pct}% (${progress.current}/${progress.total})`);
    }
  });

  const state = await wallet.waitForSyncedState();
  subscription.unsubscribe();
  console.log('\rSync: 100%                              ');

  // Unshielded (NIGHT)
  console.log('\n--- Unshielded (NIGHT) ---');
  const fmtBalances = (balances) =>
    Object.entries(balances).map(([k, v]) => `${k}: ${v}`).join(', ') || '(none)';

  console.log(`  Balances:        ${fmtBalances(state.unshielded.balances)}`);
  console.log(`  Available coins: ${state.unshielded.availableCoins.length}`);

  // Dust registration - coins with dustGeneration set are registered
  const registered = state.unshielded.availableCoins.filter((c) => c.dustGeneration);
  const unregistered = state.unshielded.availableCoins.filter((c) => !c.dustGeneration);
  console.log(`  Registered for dust: ${registered.length}`);
  console.log(`  Not registered:      ${unregistered.length}`);

  // DUST
  console.log('\n--- DUST ---');
  console.log(`  Total: ${state.dust.totalCoins}`);

  // Shielded
  console.log('\n--- Shielded ---');
  console.log(`  Balances:        ${fmtBalances(state.shielded.balances)}`);
  console.log(`  Available coins: ${state.shielded.availableCoins.length}`);

  await wallet.stop();
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
