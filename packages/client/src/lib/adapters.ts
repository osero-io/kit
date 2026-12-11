import type { Hex, RpcTransaction, RpcTransactionReceipt } from 'viem';

import {
  ConfirmationError,
  ProgressCallbackError,
  UnsupportedCapabilityError,
  type CompletedExecutionStep,
  type ExecutionFailureContext,
  type ExecutionStage,
} from './errors.js';
import { resumeExecutionPlan } from './plan.js';
import { err, errAsync, ok, ResultAsync, type Result } from './result.js';
import type {
  ConfirmationOptions,
  ConfirmedTransaction,
  ExecutionPlan,
  ExecutionProgress,
  ExecutionResumeState,
  ExecutorCapabilities,
  SendWithError,
  TransactionConfirmation,
  TransactionRequest,
  TransactionResult,
} from './types.js';
import { validateConfirmations, validateExecutionPlan, validateResumeState } from './validation.js';

export type SingleTransactionResult = {
  readonly submittedHash: Hex;
  readonly hash: Hex;
  readonly replacement?: ConfirmedTransaction['replacement'];
  readonly confirmation: TransactionConfirmation;
};

export type SingleTransactionContext = {
  readonly planId: string;
  readonly stepIndex: number;
  readonly confirmations: number;
  readonly completed: readonly ConfirmedTransaction[];
  notifySubmitted(hash: Hex): Promise<void>;
  failure(stage: ExecutionStage, hash?: Hex): ExecutionFailureContext;
};

export type SingleTxExecutor = (
  transaction: TransactionRequest,
  context: SingleTransactionContext,
) => ResultAsync<SingleTransactionResult, SendWithError>;

function withoutBigints(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(withoutBigints);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, withoutBigints(nested)]),
    );
  }
  return value;
}

/**
 * A confirmed step as it is recorded on an execution failure. It keeps the
 * receipt evidence so the failure can be turned back into resume state.
 *
 * The receipt evidence holds bigints, which `JSON.stringify` rejects. Before
 * that evidence was added, `JSON.stringify(error.execution)` worked, and error
 * handlers commonly log it. A non-enumerable `toJSON` keeps it working by
 * writing bigints as decimal strings, as `OseroError.toJSON` does. The live
 * object keeps its bigints.
 */
export function toCompletedExecutionStep(
  transaction: ConfirmedTransaction,
): CompletedExecutionStep {
  const step: CompletedExecutionStep = {
    planId: transaction.planId,
    stepId: transaction.stepId,
    stepIndex: transaction.stepIndex,
    operation: transaction.operation,
    hash: transaction.hash,
    submittedHash: transaction.submittedHash,
    ...(transaction.replacement === undefined ? {} : { replacement: transaction.replacement }),
    confirmation: transaction.confirmation,
  };
  Object.defineProperty(step, 'toJSON', {
    enumerable: false,
    value: () => withoutBigints(step),
  });
  return step;
}

export function preflightExecutorCapabilities(
  plan: ExecutionPlan,
  capabilities: ExecutorCapabilities,
): Result<void, UnsupportedCapabilityError> {
  if (plan.requirements.execution === 'atomic-batch' && !capabilities.atomicBatch) {
    return err(new UnsupportedCapabilityError('atomic-batch', capabilities.name));
  }
  if (plan.requirements.authorization === 'permit' && !capabilities.permitAuthorization) {
    return err(new UnsupportedCapabilityError('permit-authorization', capabilities.name));
  }
  if (plan.requirements.sponsored && !capabilities.sponsoredTransactions) {
    return err(new UnsupportedCapabilityError('sponsored-transactions', capabilities.name));
  }
  if (plan.requirements.chainTransitions && capabilities.chainSwitching === 'none') {
    return err(new UnsupportedCapabilityError('chain-transitions', capabilities.name));
  }
  if (capabilities.supportedChainIds !== undefined) {
    const supported = capabilities.supportedChainIds;
    const unsupported = plan.steps.find((step) => !supported.includes(step.chainId));
    if (unsupported !== undefined) {
      return err(new UnsupportedCapabilityError(`chain:${unsupported.chainId}`, capabilities.name));
    }
  }
  return ok(undefined);
}

type MinedCall = {
  readonly from: string;
  readonly to: string | null;
  readonly input: string;
  readonly value: bigint;
};

function sameHex(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase();
}

export function matchesCall(
  mined: MinedCall,
  step: Pick<TransactionRequest, 'from' | 'to' | 'data' | 'value'>,
): boolean {
  return (
    sameHex(mined.from, step.from) &&
    sameHex(mined.to, step.to) &&
    sameHex(mined.input, step.data) &&
    mined.value === step.value
  );
}

type ResumeEvidence = {
  readonly transaction: MinedCall & {
    readonly hash: string;
    readonly chainId: bigint;
    readonly blockHash: string | null;
    readonly blockNumber: bigint;
  };
  readonly receipt: {
    readonly success: boolean;
    readonly hash: string;
    readonly blockHash: string;
    readonly blockNumber: bigint;
  };
};

function rpcQuantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new TypeError('Expected a hex RPC quantity in the resume proof');
  }
  return BigInt(value);
}

/** Decode only the proof fields, before a provider can coerce malformed RPC values. */
export function decodeRpcResumeEvidence(
  transaction: RpcTransaction | null,
  receipt: RpcTransactionReceipt | null,
): ResumeEvidence | null {
  if (transaction === null || receipt === null) return null;
  return {
    transaction: {
      hash: transaction.hash,
      blockHash: transaction.blockHash,
      blockNumber: rpcQuantity(transaction.blockNumber),
      chainId: rpcQuantity(transaction.chainId),
      from: transaction.from,
      to: transaction.to,
      input: transaction.input,
      value: rpcQuantity(transaction.value),
    },
    receipt: {
      success: receipt.status === '0x1',
      hash: receipt.transactionHash,
      blockHash: receipt.blockHash,
      blockNumber: rpcQuantity(receipt.blockNumber),
    },
  };
}

function provesStep(
  { transaction, receipt }: ResumeEvidence,
  hash: Hex,
  step: TransactionRequest,
): boolean {
  return (
    receipt.success &&
    sameHex(receipt.hash, hash) &&
    sameHex(transaction.hash, hash) &&
    typeof receipt.blockHash === 'string' &&
    /^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) &&
    !/^0x0{64}$/.test(receipt.blockHash) &&
    sameHex(transaction.blockHash, receipt.blockHash) &&
    transaction.blockNumber >= 0n &&
    transaction.blockNumber === receipt.blockNumber &&
    transaction.chainId === BigInt(step.chainId) &&
    matchesCall(transaction, step)
  );
}

/** Verify the entire prefix before any pending step can be estimated or sent. */
export function verifyResume(
  plan: ExecutionPlan,
  resume: ExecutionResumeState | undefined,
  lookup: (hash: Hex) => Promise<ResumeEvidence | null>,
): ResultAsync<ExecutionResumeState, SendWithError> {
  const validated = validateResumeState(plan, resume);
  if (validated.isErr()) return errAsync(validated.error);
  // Keep the entries we verify across RPC waits, including when falling back to viem.
  const confirmed: ConfirmedTransaction[] = [];
  for (const entry of validated.value) {
    confirmed.push({ ...entry, confirmation: { ...entry.confirmation } });
  }
  const verify = async (): Promise<Result<ExecutionResumeState, ConfirmationError>> => {
    const seen = new Set<string>();
    for (const { hash, stepIndex } of confirmed) {
      const step = plan.steps[stepIndex]!;
      const failure = (): ExecutionFailureContext => ({
        planId: plan.id,
        stepId: step.id,
        stepIndex,
        operation: step.operation,
        stage: 'confirmation',
        hash,
        completed: confirmed.slice(0, stepIndex).map(toCompletedExecutionStep),
      });
      // A shared wallet transaction cannot prove its individual calls, and
      // separate transactions cannot prove a required multi-call atomic batch.
      if (
        seen.has(hash.toLowerCase()) ||
        (plan.requirements.execution === 'atomic-batch' && plan.steps.length > 1)
      ) {
        return err(
          new ConfirmationError(
            `Cannot verify a batch as individual steps at ${step.id}`,
            failure(),
          ),
        );
      }
      seen.add(hash.toLowerCase());
      try {
        // oxlint-disable-next-line no-await-in-loop -- Report the first unverified step.
        const evidence = await lookup(hash);
        if (evidence === null || !provesStep(evidence, hash, step)) {
          return err(
            new ConfirmationError(
              `Resume transaction or receipt does not match step ${step.id}`,
              failure(),
            ),
          );
        }
      } catch (cause) {
        return err(ConfirmationError.from(cause, failure()));
      }
    }
    return ok({ planId: plan.id, confirmed });
  };
  return new ResultAsync(verify());
}

export function runExecutionPlan(
  plan: ExecutionPlan,
  execute: SingleTxExecutor,
  capabilities: ExecutorCapabilities,
  options: ConfirmationOptions = {},
): ResultAsync<TransactionResult, SendWithError> {
  const validated = validateExecutionPlan(plan);
  if (validated.isErr()) return new ResultAsync(Promise.resolve(err(validated.error)));
  const confirmationCount = validateConfirmations(options.confirmations ?? 1);
  if (confirmationCount.isErr()) {
    return new ResultAsync(Promise.resolve(err(confirmationCount.error)));
  }
  const capabilityCheck = preflightExecutorCapabilities(validated.value, capabilities);
  if (capabilityCheck.isErr()) {
    return new ResultAsync(Promise.resolve(err(capabilityCheck.error)));
  }
  const resumed = resumeExecutionPlan(validated.value, options.resume);
  if (resumed.isErr()) return new ResultAsync(Promise.resolve(err(resumed.error)));

  const execution = async (): Promise<Result<TransactionResult, SendWithError>> => {
    const confirmed = [...resumed.value.confirmed];
    const progressFailures: unknown[] = [];
    const emit = async (event: ExecutionProgress): Promise<void> => {
      if (options.onProgress === undefined) return;
      try {
        await options.onProgress(event);
      } catch (cause) {
        progressFailures.push(cause);
      }
    };

    const firstPendingIndex = confirmed.length;
    const contextFor = (step: TransactionRequest, stepIndex: number): SingleTransactionContext => ({
      planId: validated.value.id,
      stepIndex,
      confirmations: confirmationCount.value,
      completed: confirmed,
      notifySubmitted: async (hash) => {
        await emit({
          type: 'step-submitted',
          planId: validated.value.id,
          stepId: step.id,
          stepIndex,
          operation: step.operation,
          hash,
        });
      },
      failure: (stage, hash) => ({
        planId: validated.value.id,
        stepId: step.id,
        stepIndex,
        operation: step.operation,
        stage,
        ...(hash === undefined ? {} : { hash }),
        completed: confirmed.map(toCompletedExecutionStep),
      }),
    });

    const preflightStep =
      validated.value.steps[firstPendingIndex] ??
      validated.value.steps[validated.value.steps.length - 1]!;
    await emit({
      type: 'preflight-complete',
      planId: validated.value.id,
      totalSteps: validated.value.steps.length,
      resumedSteps: confirmed.length,
    });
    if (progressFailures.length > 0) {
      return err(
        ProgressCallbackError.from(
          progressFailures[0],
          contextFor(
            preflightStep,
            Math.min(firstPendingIndex, validated.value.steps.length - 1),
          ).failure('progress'),
        ),
      );
    }

    // oxlint-disable no-await-in-loop -- Plans and progress callbacks must complete in order.
    for (let index = firstPendingIndex; index < validated.value.steps.length; index += 1) {
      const step = validated.value.steps[index]!;
      const context = contextFor(step, index);
      await emit({
        type: 'step-started',
        planId: validated.value.id,
        stepId: step.id,
        stepIndex: index,
        operation: step.operation,
      });
      if (progressFailures.length > 0) {
        return err(ProgressCallbackError.from(progressFailures[0], context.failure('progress')));
      }

      const sent = await execute(step, context);
      if (sent.isErr()) return err(sent.error);

      const transaction: ConfirmedTransaction = {
        planId: validated.value.id,
        stepId: step.id,
        stepIndex: index,
        operation: step.operation,
        submittedHash: sent.value.submittedHash,
        hash: sent.value.hash,
        ...(sent.value.replacement === undefined ? {} : { replacement: sent.value.replacement }),
        confirmation: sent.value.confirmation,
      };
      confirmed.push(transaction);
      await emit({ type: 'step-confirmed', transaction });
      if (progressFailures.length > 0) {
        return err(
          ProgressCallbackError.from(
            progressFailures[0],
            contextFor(step, index).failure('progress'),
          ),
        );
      }
    }
    // oxlint-enable no-await-in-loop

    const last = confirmed[confirmed.length - 1]!;
    const result: TransactionResult = {
      planId: validated.value.id,
      transactions: confirmed,
      txHash: last.hash,
    };
    await emit({ type: 'plan-completed', result });
    if (progressFailures.length > 0) {
      const lastStep = validated.value.steps[validated.value.steps.length - 1]!;
      return err(
        ProgressCallbackError.from(
          progressFailures[0],
          contextFor(lastStep, validated.value.steps.length - 1).failure('progress'),
        ),
      );
    }
    return ok(result);
  };

  return new ResultAsync(execution());
}
