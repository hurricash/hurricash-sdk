import assert from 'node:assert/strict';
import test from 'node:test';
import { address } from '@solana/kit';
import {
  BEARER_NOTE_PREFIX,
  DEPOSIT_INVOICE_PREFIX,
  encodeBearerNote,
  encodeDepositInvoice,
  makeBearerNote,
  openBearerNote,
  readBearerNote,
  readDepositInvoice,
} from '../src/bearer-note.ts';
import { chainPool, depositInstruction, poolProgram } from '../src/chain.ts';
import { bytesToHex, noteIdentifiers, POOLS } from '../src/index.ts';

const fixtureGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const fixtureSecret = Uint8Array.from({ length: 64 }, (_, i) => i);
const vector = `${BEARER_NOTE_PREFIX}${fixtureGenesis}-25-${bytesToHex(fixtureSecret)}-162268db8b48b62c`;

test('reads the V1 checksum vector and preserves the original deposit and spend identifiers', async () => {
  assert.equal(encodeBearerNote(fixtureGenesis, '25', fixtureSecret), vector);
  const { context } = await chainPool(fixtureGenesis, '25');
  const ids = noteIdentifiers(fixtureSecret, context);
  const restored = await openBearerNote(vector);
  assert.deepEqual(restored, {
    genesis: fixtureGenesis,
    program: poolProgram,
    pool: '25',
    secret: fixtureSecret,
    context,
    ...ids,
  });
  restored.secret.fill(0);
  assert.deepEqual(await readBearerNote(vector), {
    genesis: fixtureGenesis,
    program: poolProgram,
    pool: '25',
    commitment: bytesToHex(ids.commitment),
  });
});

test('a freshly generated note restores the displayed commitment in each denomination', async () => {
  for (const { id } of POOLS) {
    const { text, ...header } = await makeBearerNote(fixtureGenesis, id);
    assert.deepEqual(await readBearerNote(text), header);
    assert.equal(header.pool, id);
    const second = await makeBearerNote(fixtureGenesis, id);
    assert.notEqual(second.commitment, header.commitment);
  }
});

test('the same secret in another pool or genesis yields a distinct commitment and nullifier', async () => {
  const opened = await Promise.all([
    openBearerNote(vector),
    openBearerNote(encodeBearerNote(mainnet, '25', fixtureSecret)),
    openBearerNote(encodeBearerNote(fixtureGenesis, '50', fixtureSecret)),
  ]);
  for (const field of ['commitment', 'nullifier'] as const)
    assert.equal(new Set(opened.map((n) => bytesToHex(n[field]))).size, opened.length);
  for (const note of opened) note.secret.fill(0);
});

test('rejects changes to any field, noncanonical inputs, and truncated or extended credentials', async () => {
  const hex = bytesToHex(fixtureSecret);
  for (const damaged of [
    vector.replace('sol-', 'eth-'),
    vector.replace('v1-', 'v2-'),
    vector.replace(fixtureGenesis, mainnet),
    vector.replace(fixtureGenesis, '1' + fixtureGenesis),
    vector.replace(fixtureGenesis, '0'.repeat(44)),
    vector.replace('-25-', '-50-'),
    vector.replace('-25-', '-25.0-'),
    vector.replace('-25-', '-5-'),
    vector.replace(hex, hex.toUpperCase()),
    vector.replace(hex, 'ff' + hex.slice(2)),
    vector.replace(hex, hex.slice(2)),
    vector.replace(hex, hex + 'ff'),
    vector.slice(0, -1) + 'd',
    vector + '-',
    vector + '\n',
    ' ' + vector,
    vector.repeat(3),
  ]) {
    await assert.rejects(openBearerNote(damaged), (error: Error) => !error.message.includes(hex));
  }
  for (const length of [0, 32, 63, 65, 128])
    assert.throws(() => encodeBearerNote(fixtureGenesis, '25', new Uint8Array(length)));
});

test('serializes the invoice checksum vector using only public fields', () => {
  const commitment = bytesToHex(fixtureSecret.subarray(0, 48));
  const header = { genesis: fixtureGenesis, program: poolProgram, pool: '25' as const, commitment };
  const encoded = encodeDepositInvoice(header);
  assert.equal(encoded, `${DEPOSIT_INVOICE_PREFIX}${fixtureGenesis}-25-${commitment}-4c182fdcee418f75`);
  assert.deepEqual(readDepositInvoice(encoded), header);
  assert.throws(() => encodeDepositInvoice({ ...header, program: mainnet }));
  assert.throws(() => encodeDepositInvoice({ ...header, commitment: commitment.toUpperCase() }));
  assert.throws(() => encodeDepositInvoice({ ...header, commitment: bytesToHex(fixtureSecret) }));
  for (const invalid of [
    encoded.replace(fixtureGenesis, mainnet),
    encoded.replace('-25-', '-50-'),
    encoded.replace('-25-', '-25.0-'),
    encoded.replace(commitment, 'ff' + commitment.slice(2)),
    encoded.replace('4c182fdcee418f75', '0000000000000000'),
    encoded.replace('-v1-', '-v2-'),
    encoded + '\n',
    vector,
    vector.replace(BEARER_NOTE_PREFIX, DEPOSIT_INVOICE_PREFIX),
  ])
    assert.throws(() => readDepositInvoice(invalid));
});

test('third-party invoice funding builds the identical deposit instruction without the note', async () => {
  const opened = await openBearerNote(vector);
  const invoice = encodeDepositInvoice(await readBearerNote(vector));
  assert.ok(!invoice.includes(bytesToHex(opened.secret)));
  assert.ok(!invoice.includes(bytesToHex(opened.nullifier)));
  await assert.rejects(openBearerNote(invoice));
  const request = readDepositInvoice(invoice);
  const payer = address(mainnet);
  const expected = await depositInstruction(fixtureGenesis, '25', payer, opened.commitment, 0);
  const actual = await depositInstruction(
    request.genesis,
    request.pool,
    payer,
    Buffer.from(request.commitment, 'hex'),
    0,
  );
  assert.equal(actual.programAddress, expected.programAddress);
  assert.deepEqual(actual.data, expected.data);
  assert.deepEqual(
    actual.accounts.map(({ address, role }) => [address, role]),
    expected.accounts.map(({ address, role }) => [address, role]),
  );
  opened.secret.fill(0);
});
