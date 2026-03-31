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
  console.log(`register-dust - Register NIGHT UTxOs for DUST generation on Midnight

Usage:
  node register-dust.mjs --seed <path> [--network preview|preprod]

Options:
  -s, --seed <path>      Path to file containing hex-encoded wallet seed (required)
  -n, --network <name>   Target network: "preview" or "preprod" (default: preview)
  -h, --help             Show this help message

Requires a proof server running at localhost:6300.`);
  process.exit(0);
}

const network = values.network;
if (network !== 'preview' && network !== 'preprod') {
  console.error(`Invalid network "${network}". Must be "preview" or "preprod".`);
  process.exit(1);
}

if (!values.seed) {
  console.error('Usage: node register-dust.mjs --seed <path-to-seed-file> [--network preview|preprod]');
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

async function checkProofServer() {
  try {
    const res = await fetch(`${configuration.provingServerUrl}ready`);
    const body = await res.json();
    if (body.status === 'ok') {
      console.log('Proof server: ok');
      return;
    }
    console.error(`Proof server returned unexpected status: ${JSON.stringify(body)}`);
  } catch {
    console.error(`Cannot reach proof server at ${configuration.provingServerUrl}`);
    console.error('Start one with:\n');
    console.error('  docker run -p 6300:6300 midnightntwrk/proof-server:8.0.3\n');
    process.exit(1);
  }
}

async function main() {
  console.log(`Network: ${network}`);

  await checkProofServer();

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

  const { unshielded } = await wallet.waitForSyncedState();
  subscription.unsubscribe();
  console.log('\rSync: 100%                              ');

  console.log(`Unshielded coins available: ${unshielded.availableCoins.length}`);

  if (unshielded.availableCoins.length === 0) {
    console.error('No unshielded NIGHT coins to register. Fund the wallet first.');
    await wallet.stop();
    process.exit(1);
  }

  console.log('Registering NIGHT UTxOs for DUST generation...');

  try {
    console.log('  Creating registration recipe...');
    const recipe = await wallet.registerNightUtxosForDustGeneration(
      unshielded.availableCoins,
      unshieldedKeystore.getPublicKey(),
      (payload) => unshieldedKeystore.signData(payload),
    );

    console.log('  Finalizing (proving)...');
    const tx = await wallet.finalizeRecipe(recipe);

    console.log('  Submitting transaction...');
    const result = await wallet.submitTransaction(tx);

    const txHash = result?.hash ?? result?.transactionHash ?? result;
    console.log(`Registration submitted: ${txHash}`);
  } catch (err) {
    if (err.message?.includes('ECONNREFUSED') || err.message?.includes('fetch failed')) {
      console.error(`\nFailed to connect to proof server at ${configuration.provingServerUrl}`);
      console.error('Make sure the proof server is running (default: localhost:6300).');
    } else {
      console.error('\nRegistration failed:', err.message ?? err);
    }
    await wallet.stop();
    process.exit(1);
  }

  await wallet.stop();
}

main().catch((err) => {
  console.error('Fatal:', err.message ?? err);
  process.exit(1);
});
