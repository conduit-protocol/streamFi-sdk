/**
 * Tests for issue #1341 – StreamEventFilterBuilder
 *
 * Verifies:
 *  - Fluent builder correctly encodes address filters as Soroban XDR ScVal topics
 *  - Ledger range bounds validation
 *  - build() produces the correct BuiltEventFilter descriptor
 */

import { describe, it, expect } from 'vitest';
import { Address } from '@stellar/stellar-sdk';
import { StreamEventFilterBuilder } from '../events.js';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const SENDER   = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const RECIP    = 'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6';
const TOKEN    = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

describe('StreamEventFilterBuilder.build()', () => {
  it('produces the correct contractId and startLedger', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .startLedger(500)
      .build();

    expect(result.contractId).toBe(CONTRACT);
    expect(result.startLedger).toBe(500);
    expect(result.endLedger).toBeUndefined();
  });

  it('defaults startLedger to 0 when not set', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT).build();
    expect(result.startLedger).toBe(0);
  });

  it('encodes a sender address filter as a ScVal address topic segment', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .sender(SENDER)
      .startLedger(1)
      .build();

    expect(result.topicFilters).toHaveLength(1);
    const [segment] = result.topicFilters[0];
    // Round-trip: decoding the encoded ScVal must recover the original address.
    expect(Address.fromScVal(segment).toString()).toBe(SENDER);
  });

  it('encodes a recipient address filter as a ScVal address topic segment', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .recipient(RECIP)
      .startLedger(1)
      .build();

    expect(result.topicFilters).toHaveLength(1);
    expect(Address.fromScVal(result.topicFilters[0][0]).toString()).toBe(RECIP);
  });

  it('encodes a token address filter as a ScVal address topic segment', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .token(TOKEN)
      .startLedger(1)
      .build();

    expect(result.topicFilters).toHaveLength(1);
    expect(Address.fromScVal(result.topicFilters[0][0]).toString()).toBe(TOKEN);
  });

  it('produces multiple topic segments when sender + recipient are both set', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .sender(SENDER)
      .recipient(RECIP)
      .startLedger(1)
      .build();

    expect(result.topicFilters).toHaveLength(2);
    expect(Address.fromScVal(result.topicFilters[0][0]).toString()).toBe(SENDER);
    expect(Address.fromScVal(result.topicFilters[1][0]).toString()).toBe(RECIP);
  });

  it('produces an empty topicFilters array when no address filters are set', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .startLedger(100)
      .build();

    expect(result.topicFilters).toHaveLength(0);
  });

  it('includes endLedger in the result when set', () => {
    const result = new StreamEventFilterBuilder(RPC_URL, CONTRACT)
      .startLedger(100)
      .endLedger(200)
      .build();

    expect(result.endLedger).toBe(200);
  });

  it('throws when endLedger <= startLedger', () => {
    expect(() =>
      new StreamEventFilterBuilder(RPC_URL, CONTRACT)
        .startLedger(500)
        .endLedger(500)
        .build(),
    ).toThrow();
  });

  it('throws when endLedger < startLedger', () => {
    expect(() =>
      new StreamEventFilterBuilder(RPC_URL, CONTRACT)
        .startLedger(500)
        .endLedger(100)
        .build(),
    ).toThrow();
  });
});
