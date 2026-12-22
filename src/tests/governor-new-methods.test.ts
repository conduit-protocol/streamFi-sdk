import { describe, it, expect, vi, beforeEach } from "vitest";
import { Keypair, nativeToScVal, xdr as _xdr } from "@stellar/stellar-sdk";
import type { ConduitConfig } from "../types/index.js";
import { VoteType } from "../governor.js";

// ── Hoist mocks ───────────────────────────────────────────────────────────────

const {
  mockBuildTx,
  mockSimulate,
  mockInvokeContract,
  mockResolveFee,
  mockGetServer,
} = vi.hoisted(() => ({
  mockBuildTx: vi.fn().mockResolvedValue({ _stub: "tx" }),
  mockSimulate: vi.fn(),
  mockInvokeContract: vi.fn().mockResolvedValue("mock-tx-hash"),
  mockResolveFee: vi.fn().mockReturnValue("1000"),
  mockGetServer: vi.fn(),
}));

vi.mock("../soroban.js", () => ({
  buildContractCallTx: mockBuildTx,
  simulateReadOnly: mockSimulate,
  invokeContract: mockInvokeContract,
  resolveFee: mockResolveFee,
  getServer: mockGetServer,
  scValToU64: (v: { u64: () => { toString: () => string } }) =>
    BigInt(v.u64().toString()),
  scValToU32: (v: { u32: () => number }) => v.u32(),
  scValToI128: (v: {
    i128: () => {
      hi: () => { toString: () => string };
      lo: () => { toString: () => string };
    };
  }) => {
    const i128 = v.i128();
    return (BigInt(i128.hi().toString()) << 64n) | BigInt(i128.lo().toString());
  },
  NETWORK_PASSPHRASE: {
    testnet: "Test SDF Network ; September 2015",
    mainnet: "Public Global Stellar Network ; September 2015",
    local: "Standalone Network ; February 2017",
  },
  DEFAULT_RPC: {
    testnet: "https://soroban-testnet.stellar.org",
    mainnet: "https://mainnet.sorobanrpc.com",
    local: "http://localhost:8000/soroban/rpc",
  },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const GOVERNOR_ADDR =
  "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
const KEYPAIR = Keypair.random();

function cfg(withKeypair = true): ConduitConfig {
  const base: ConduitConfig = {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    governorAddress: GOVERNOR_ADDR,
  };
  if (withKeypair) {
    base.keypair = KEYPAIR;
  }
  return base;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  mockBuildTx.mockReset().mockResolvedValue({ _stub: "tx" });
  mockSimulate.mockReset();
  mockInvokeContract.mockReset().mockResolvedValue("mock-tx-hash");
  mockResolveFee.mockReset().mockReturnValue("1000");
});

describe("GovernorModule — VoteType enum", () => {
  it("exports VoteType enum with correct values", () => {
    expect(VoteType.For).toBe(0);
    expect(VoteType.Against).toBe(1);
    expect(VoteType.Abstain).toBe(2);
  });
});

describe("GovernorModule — createProposal", () => {
  it("throws when no signer is configured", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg(false));
    await expect(
      mod.createProposal("Test proposal", { feeBps: 30 }),
    ).rejects.toThrow(/keypair.*required/i);
  });

  it("submits a proposal with description and config", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    const txHash = await mod.createProposal("Increase fee", { feeBps: 50 });

    expect(txHash).toBe("mock-tx-hash");
    expect(mockBuildTx).toHaveBeenCalledOnce();
    expect(mockInvokeContract).toHaveBeenCalledOnce();

    const buildCall = mockBuildTx.mock.calls[0];
    expect(buildCall[4]).toBe("propose"); // method name
  });

  it("respects AbortSignal", async () => {
    const { GovernorModule } = await import("../governor.js");
    const abortController = new AbortController();
    abortController.abort();

    const mod = new GovernorModule(cfg());
    await expect(
      mod.createProposal("Test", {}, abortController.signal),
    ).rejects.toThrow("Aborted");
  });
});

describe("GovernorModule — castVote", () => {
  it("throws when no signer is configured", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg(false));
    await expect(mod.castVote(1, VoteType.For)).rejects.toThrow(
      /keypair.*required/i,
    );
  });

  it("casts a For vote", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    const txHash = await mod.castVote(42, VoteType.For);

    expect(txHash).toBe("mock-tx-hash");
    expect(mockBuildTx).toHaveBeenCalledOnce();

    const buildCall = mockBuildTx.mock.calls[0];
    expect(buildCall[4]).toBe("castVote");
  });

  it("casts an Against vote", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    const txHash = await mod.castVote(42, VoteType.Against);
    expect(txHash).toBe("mock-tx-hash");
  });

  it("casts an Abstain vote", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    const txHash = await mod.castVote(42, VoteType.Abstain);
    expect(txHash).toBe("mock-tx-hash");
  });

  it("validates proposal ID", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    await expect(mod.castVote(-1, VoteType.For)).rejects.toThrow(
      /Invalid proposal id/i,
    );
    await expect(mod.castVote(1.5, VoteType.For)).rejects.toThrow(
      /Invalid proposal id/i,
    );
  });

  it("validates vote type", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    await expect(mod.castVote(1, 999 as VoteType)).rejects.toThrow(
      /Invalid vote type/i,
    );
  });

  it("respects AbortSignal", async () => {
    const { GovernorModule } = await import("../governor.js");
    const abortController = new AbortController();
    abortController.abort();

    const mod = new GovernorModule(cfg());
    await expect(
      mod.castVote(1, VoteType.For, abortController.signal),
    ).rejects.toThrow("Aborted");
  });
});

describe("GovernorModule — queueProposal", () => {
  it("throws when no signer is configured", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg(false));
    await expect(mod.queueProposal(1)).rejects.toThrow(/keypair.*required/i);
  });

  it("queues a proposal", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    const txHash = await mod.queueProposal(42);

    expect(txHash).toBe("mock-tx-hash");
    expect(mockBuildTx).toHaveBeenCalledOnce();

    const buildCall = mockBuildTx.mock.calls[0];
    expect(buildCall[4]).toBe("queue");
  });

  it("validates proposal ID", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    await expect(mod.queueProposal(-1)).rejects.toThrow(/Invalid proposal id/i);
  });

  it("respects AbortSignal", async () => {
    const { GovernorModule } = await import("../governor.js");
    const abortController = new AbortController();
    abortController.abort();

    const mod = new GovernorModule(cfg());
    await expect(mod.queueProposal(1, abortController.signal)).rejects.toThrow(
      "Aborted",
    );
  });
});

describe("GovernorModule — isProposalReadyForExecution", () => {
  it("returns true when proposal is ready", async () => {
    const { GovernorModule } = await import("../governor.js");
    mockSimulate.mockResolvedValueOnce(_xdr.ScVal.scvBool(true));

    const mod = new GovernorModule(cfg());
    const result = await mod.isProposalReadyForExecution(42);

    expect(result).toBe(true);
    expect(mockBuildTx).toHaveBeenCalledOnce();

    const buildCall = mockBuildTx.mock.calls[0];
    expect(buildCall[4]).toBe("isReadyForExecution");
  });

  it("returns false when proposal is not ready", async () => {
    const { GovernorModule } = await import("../governor.js");
    mockSimulate.mockResolvedValueOnce(_xdr.ScVal.scvBool(false));

    const mod = new GovernorModule(cfg());
    const result = await mod.isProposalReadyForExecution(42);

    expect(result).toBe(false);
  });

  it("returns false when method does not exist on contract", async () => {
    const { GovernorModule } = await import("../governor.js");
    mockSimulate.mockRejectedValueOnce(new Error("method not found"));

    const mod = new GovernorModule(cfg());
    const result = await mod.isProposalReadyForExecution(42);

    expect(result).toBe(false);
  });

  it("validates proposal ID", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    await expect(mod.isProposalReadyForExecution(-1)).rejects.toThrow(
      /Invalid proposal id/i,
    );
  });
});

describe("GovernorModule — executeProposal", () => {
  it("throws when no signer is configured", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg(false));
    await expect(mod.executeProposal(1)).rejects.toThrow(/keypair.*required/i);
  });

  it("throws when proposal is not ready", async () => {
    const { GovernorModule } = await import("../governor.js");
    mockSimulate.mockResolvedValueOnce(_xdr.ScVal.scvBool(false));

    const mod = new GovernorModule(cfg());
    await expect(mod.executeProposal(42)).rejects.toThrow(
      /not ready for execution/i,
    );
  });

  it("executes a ready proposal", async () => {
    const { GovernorModule } = await import("../governor.js");
    mockSimulate.mockResolvedValueOnce(_xdr.ScVal.scvBool(true));

    const mod = new GovernorModule(cfg());
    const txHash = await mod.executeProposal(42);

    expect(txHash).toBe("mock-tx-hash");
    expect(mockInvokeContract).toHaveBeenCalledOnce();
  });

  it("validates proposal ID", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    await expect(mod.executeProposal(-1)).rejects.toThrow(
      /Invalid proposal id/i,
    );
  });

  it("respects AbortSignal", async () => {
    const { GovernorModule } = await import("../governor.js");
    const abortController = new AbortController();
    abortController.abort();

    const mod = new GovernorModule(cfg());
    await expect(
      mod.executeProposal(1, abortController.signal),
    ).rejects.toThrow("Aborted");
  });
});

describe("GovernorModule — getProposalExecutionStatus", () => {
  it("returns execution status with timelock countdown", async () => {
    const { GovernorModule } = await import("../governor.js");

    // Mock getConfig to return config with timelock delay
    const configResponse = _xdr.ScVal.scvMap([
      new _xdr.ScMapEntry({
        key: _xdr.ScVal.scvSymbol("timelock_delay"),
        val: _xdr.ScVal.scvU64(_xdr.Uint64.fromNumber(3600)), // 1 hour
      }),
    ]);

    // Mock getProposalQueuedTime to return queued timestamp
    const now = Math.floor(Date.now() / 1000);
    const queuedTime = now - 1800; // Queued 30 mins ago

    mockSimulate
      .mockResolvedValueOnce(configResponse) // getConfig response
      .mockResolvedValueOnce(
        _xdr.ScVal.scvU64(_xdr.Uint64.fromNumber(queuedTime)),
      ); // getProposalQueuedTime response

    const mod = new GovernorModule(cfg());
    const status = await mod.getProposalExecutionStatus(42);

    expect(status.canExecute).toBe(false);
    expect(status.secondsRemaining).toBeLessThanOrEqual(1800); // ~30 mins remaining
    expect(status.expiresAt).toBe(queuedTime + 3600);
  });

  it("returns canExecute true when timelock has elapsed", async () => {
    const { GovernorModule } = await import("../governor.js");

    const configResponse = _xdr.ScVal.scvMap([
      new _xdr.ScMapEntry({
        key: _xdr.ScVal.scvSymbol("timelock_delay"),
        val: _xdr.ScVal.scvU64(_xdr.Uint64.fromNumber(1800)), // 30 mins
      }),
    ]);

    const now = Math.floor(Date.now() / 1000);
    const queuedTime = now - 3600; // Queued 1 hour ago (past the 30 min delay)

    mockSimulate
      .mockResolvedValueOnce(configResponse)
      .mockResolvedValueOnce(
        _xdr.ScVal.scvU64(_xdr.Uint64.fromNumber(queuedTime)),
      );

    const mod = new GovernorModule(cfg());
    const status = await mod.getProposalExecutionStatus(42);

    expect(status.canExecute).toBe(true);
    expect(status.secondsRemaining).toBe(0);
  });

  it("returns default status when contract method fails", async () => {
    const { GovernorModule } = await import("../governor.js");
    mockSimulate.mockRejectedValueOnce(new Error("method not found"));

    const mod = new GovernorModule(cfg());
    const status = await mod.getProposalExecutionStatus(42);

    expect(status.canExecute).toBe(false);
    expect(status.secondsRemaining).toBe(0);
    expect(status.expiresAt).toBeGreaterThan(0);
  });

  it("validates proposal ID", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule(cfg());

    await expect(mod.getProposalExecutionStatus(-1)).rejects.toThrow(
      /Invalid proposal id/i,
    );
    await expect(mod.getProposalExecutionStatus(1.5)).rejects.toThrow(
      /Invalid proposal id/i,
    );
  });

  it("respects AbortSignal", async () => {
    const { GovernorModule } = await import("../governor.js");
    const abortController = new AbortController();
    abortController.abort();

    const mod = new GovernorModule(cfg());
    await expect(
      mod.getProposalExecutionStatus(1, abortController.signal),
    ).rejects.toThrow("Aborted");
  });

  it("throws when no governor address is configured", async () => {
    const { GovernorModule } = await import("../governor.js");
    const mod = new GovernorModule({
      network: "testnet",
      rpcUrl: "https://soroban-testnet.stellar.org",
      keypair: Keypair.random(),
    });

    await expect(mod.getProposalExecutionStatus(1)).rejects.toThrow(
      /governorAddress/i,
    );
  });
});
