import { BrowserProvider, FeeData, Transaction, Wallet, type TransactionResponse } from 'ethers';
import { onTestFinished, vi } from 'vitest';

import { sendWith } from './ethers.js';
import { ChainMismatchError } from './lib/errors.js';
import {
  createExecutionPlan,
  createTransactionRequest,
  executionResumeStateFromError,
} from './lib/plan.js';

const TARGET = '0x2222222222222222222222222222222222222222';
const HASH = `0x${'ab'.repeat(32)}`;

// Keep ethers' network detection, request formatting and signing real. Only the
// transport and the lookup of the confirmed transaction are local fixtures.
async function setup(
  kind: 'JsonRpcSigner' | 'Wallet',
  network: 'any' | 'fixed' | 'static' = 'any',
) {
  const key = Wallet.createRandom();
  let chainId = '0x1';
  const switchChain = () => {
    chainId = '0x2105';
  };
  const estimate = vi.fn<(transaction: unknown) => string>(() => '0x5208');
  const broadcast = vi.fn<(transaction: unknown) => string>(() => HASH);
  const provider = new BrowserProvider(
    {
      async request({ method, params }) {
        const [transaction] = Array.isArray(params) ? params : [];
        switch (method) {
          case 'eth_accounts':
            return [key.address];
          case 'eth_chainId':
            return chainId;
          case 'eth_estimateGas':
            return estimate(transaction);
          case 'eth_blockNumber':
          case 'eth_getTransactionCount':
            return '0x0';
          case 'eth_sendTransaction':
            return broadcast(transaction);
          default:
            throw new Error(`Unexpected RPC method ${method}`);
        }
      },
    },
    network === 'any' ? 'any' : 1,
    { staticNetwork: network === 'static' },
  );
  onTestFinished(() => provider.destroy());
  const signer =
    kind === 'Wallet' ? new Wallet(key.privateKey, provider) : await provider.getSigner();
  await provider.getNetwork();
  const send = vi.spyOn(signer, 'sendTransaction');
  const response = {
    hash: HASH,
    replaceableTransaction: () => response,
    wait: async () => ({ hash: HASH, status: 1, blockNumber: 1, gasUsed: 21000n, gasPrice: 1n }),
  } as unknown as TransactionResponse;
  vi.spyOn(provider, 'getTransaction').mockResolvedValue(response);
  vi.spyOn(provider, 'getFeeData').mockResolvedValue(new FeeData(1n));
  vi.spyOn(provider, 'broadcastTransaction').mockImplementation(async (raw) => {
    broadcast(raw);
    return response;
  });

  const step = createTransactionRequest({
    id: 'first',
    chainId: 1,
    from: key.address as `0x${string}`,
    to: TARGET,
    data: '0x1234',
    operation: 'SWAP_EXACT_IN',
  })._unsafeUnwrap();
  const plan = createExecutionPlan({ steps: [step] })._unsafeUnwrap();
  const twoSteps = createExecutionPlan({
    steps: [step, { ...step, id: 'second', data: '0x5678' }],
  })._unsafeUnwrap();
  return { signer, plan, twoSteps, switchChain, estimate, send, broadcast };
}

describe.each(['JsonRpcSigner', 'Wallet'] as const)('%s with a switchable provider', (kind) => {
  it('checks the active chain on the first execution after a switch', async () => {
    const { signer, plan, switchChain, estimate, send, broadcast } = await setup(kind);
    switchChain();

    const result = await sendWith(signer, plan);

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(ChainMismatchError);
    expect(result._unsafeUnwrapErr()).toMatchObject({ expectedChainId: 1, actualChainId: 8453 });
    expect(estimate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('keeps the confirmed prefix and stops before estimating the next step', async () => {
    const { signer, twoSteps, switchChain, estimate, send, broadcast } = await setup(kind);

    const result = await sendWith(signer, twoSteps, {
      onProgress(event) {
        if (event.type === 'step-confirmed') switchChain();
      },
    });

    const error = result._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(ChainMismatchError);
    expect(error).toMatchObject({
      expectedChainId: 1,
      actualChainId: 8453,
      execution: { stage: 'preflight', stepIndex: 1, completed: [{ hash: HASH }] },
    });
    expect(executionResumeStateFromError(twoSteps, error).isOk()).toBe(true);
    expect(estimate).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it.each(['succeeds', 'fails'])('checks the chain again when estimation %s', async (outcome) => {
    const { signer, plan, switchChain, estimate, send, broadcast } = await setup(kind);
    estimate.mockImplementationOnce(() => {
      switchChain();
      if (outcome === 'fails') throw new Error('chain changed');
      return '0x5208';
    });

    const result = await sendWith(signer, plan);

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(ChainMismatchError);
    expect(estimate).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('pins the plan chain on the estimate and submission', async () => {
    const { signer, plan, estimate, send, broadcast } = await setup(kind);

    const result = await sendWith(signer, plan);

    expect(result.isOk()).toBe(true);
    expect(estimate).toHaveBeenCalledWith(expect.objectContaining({ chainId: '0x1' }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ chainId: 1 }));
    if (kind === 'JsonRpcSigner') {
      expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ chainId: '0x1' }));
    } else {
      const raw = broadcast.mock.calls[0]![0] as string;
      expect(Transaction.from(raw).chainId).toBe(1n);
    }
  });
});

it.each(['fixed', 'static', 'any'] as const)(
  'checks a plan for the newly selected chain with a %s provider',
  async (network) => {
    const { signer, plan, switchChain, estimate, send } = await setup('JsonRpcSigner', network);
    const switchedPlan = createExecutionPlan({
      steps: [{ ...plan.steps[0]!, chainId: 8453 }],
    })._unsafeUnwrap();
    switchChain();

    const result = await sendWith(signer, switchedPlan);

    if (network === 'any') {
      expect(result.isOk()).toBe(true);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ chainId: 8453 }));
      return;
    }
    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: network === 'fixed' ? 'RPC_REQUEST_FAILED' : 'CHAIN_MISMATCH',
    });
    expect(estimate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);
