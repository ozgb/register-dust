# register-dust

Scripts for registering NIGHT for DUST generation on the Midnight network.

## Prerequisites

- Node.js
- A proof server running at `localhost:6300` (required by `register-dust`)
- A hex-encoded wallet seed in a file

## Install

```bash
npm install
```

## Proof server

`register-dust` needs a local proof server for transaction finalization. Start one with:

```bash
docker run -p 6300:6300 midnightntwrk/proof-server:8.0.3
```

## Generate a seed

```bash
openssl rand -hex 32 > seed.hex
```

## Scripts

### show-address

Display wallet addresses (unshielded, shielded, dust) derived from a seed. Does not require network access or a proof server.

```bash
node show-address.mjs --seed seed.hex [--network preview|preprod]
```

### register-dust

Initialize wallet, sync with the network, and register all NIGHT UTxOs for DUST generation.

```bash
node register-dust.mjs --seed seed.hex [--network preview|preprod]
```

### wallet-status

Show wallet balances, dust registration status, and coin counts.

```bash
node wallet-status.mjs --seed seed.hex [--network preview|preprod]
```

## Options

All scripts accept:

| Flag | Description | Default |
|------|-------------|---------|
| `-s, --seed <path>` | Path to hex-encoded seed file | (required) |
| `-n, --network <name>` | `preview` or `preprod` | `preview` |
| `-h, --help` | Show help | |
