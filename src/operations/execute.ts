import { CliError, cliErrorDetails, errorMessage } from "../errors.js";
import { OperationRecorder, withOperationId } from "./recorder.js";
import { OperationLogStore } from "./store.js";

export interface OperationExecutionOptions {
  apply: boolean;
  operationStoreDirectory: string;
  command: string;
  environment: string;
  rollbackTarget?: string;
}

/** Own the full operation lifecycle around one command's recorded changes. */
export async function executeOperation<T extends object>(
  options: OperationExecutionOptions,
  action: (recorder: OperationRecorder | undefined) => Promise<T>
): Promise<T & { operationId?: string }> {
  const recorder = options.apply
    ? new OperationRecorder(
        new OperationLogStore(options.operationStoreDirectory),
        options.command,
        options.environment
      )
    : undefined;
  try {
    const result = await action(recorder);
    return withOperationId(result, await recorder?.complete());
  } catch (error) {
    await recorder?.fail(error);
    const suffix = recorder?.hasActions
      ? `；可使用 operation-id ${recorder.operationId} 回滚${options.rollbackTarget ?? "已执行变更"}`
      : "";
    const details = error instanceof CliError
      ? cliErrorDetails(error)
      : { code: "CLI_ERROR" as const };
    throw new CliError(
      `${errorMessage(error)}${suffix}`,
      error instanceof CliError ? error.exitCode : 1,
      details
    );
  }
}
