/**
 * Example: Create a 30-day USDC stream on testnet.
 *
 * Run with:
 *   STELLAR_SECRET=S... FACTORY_ADDRESS=C... npx ts-node examples/create-stream.ts
 *
 * Requires STELLAR_SECRET and FACTORY_ADDRESS env variables to be set.
 */

import { ConduitClient } from '../src/index.js';
import { Keypair }        from '@stellar/stellar-sdk';

const secret = process.env['STELLAR_SECRET'];
const factoryAddress = process.env['FACTORY_ADDRESS'];

function requireEnv(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

let validatedSecret: string;
let validatedFactoryAddress: string;
try {
  validatedSecret = requireEnv('STELLAR_SECRET', secret);
  validatedFactoryAddress = requireEnv('FACTORY_ADDRESS', factoryAddress);
} catch (error) {
  console.error(`Configuration error: ${(error as Error).message}`);
  console.error('Usage: STELLAR_SECRET=S... FACTORY_ADDRESS=C... npx tsx examples/create-stream.ts');
  process.exit(1);
}

const keypair = Keypair.fromSecret(validatedSecret);

const client = new ConduitClient({
  network: 'testnet',
  keypair,
  factoryAddress: validatedFactoryAddress,
});

async function main() {
  console.log('Creating stream…');

  const result = await client.streams.create({
    recipient:       'GABC1234RECIPIENTADDRESSEXAMPLE000000000000000000000000',
    token:           'native',   // XLM
    depositAmount:   '1000',     // 1 000 XLM total
    durationSeconds: 30 * 24 * 3600,  // 30 days
    clawbackEnabled: false,
  });

  console.log('✅ Stream created!');
  console.log('  Stream ID:      ', result.streamId.toString());
  console.log('  Stream address: ', result.streamAddress);
  console.log('  Transaction:    ', result.txHash);

  // Check withdrawable
  const available = await client.streams.withdrawable(result.streamId);
  console.log('  Withdrawable now:', available.toString(), 'stroops');
}

main().catch(err => { console.error(err); process.exit(1); });
