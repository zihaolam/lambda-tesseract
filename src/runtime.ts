/**
 * A Lambda custom runtime: the loop that the Lambda Runtime API expects.
 *
 * Lambda has no managed Bun runtime, but it runs any container image (or
 * `provided.al2023` zip) whose process does this loop:
 *   GET  /invocation/next          → wait for the next event
 *   POST /invocation/{id}/response → the result
 *   POST /invocation/{id}/error    → a failure
 * and posts to /init/error if it cannot start.
 * https://docs.aws.amazon.com/lambda/latest/dg/runtimes-api.html
 */
import { type AnyTaggedError, Result, TaggedError } from "better-result";

const VERSION = "2018-06-01";

/** A call to the Runtime API failed. The loop cannot go on without it, so
 * the process exits and Lambda starts a new environment. */
export class RuntimeApiError extends TaggedError("RuntimeApiError")<{
  url: string;
  status?: number;
  cause?: unknown;
  message: string;
}> {}

/** The handler threw: a defect, not one of its typed failures. It is still
 * reported as this invocation's error, so the caller sees it. */
export class HandlerDefectError extends TaggedError("HandlerDefectError")<{
  cause: unknown;
  message: string;
}> {}

export type Handler = (
  event: unknown,
) => Result<unknown, AnyTaggedError> | Promise<Result<unknown, AnyTaggedError>>;

const errorBody = (err: AnyTaggedError) => ({
  errorType: err._tag,
  errorMessage: err.message,
});

const send = (url: string, init?: RequestInit) =>
  Result.gen(async function* () {
    const res = yield* Result.await(
      Result.tryPromise({
        try: () => fetch(url, init),
        catch: (cause) =>
          new RuntimeApiError({ url, cause, message: `fetch ${url} failed` }),
      }),
    );
    if (!res.ok)
      return Result.err(
        new RuntimeApiError({
          url,
          status: res.status,
          message: `${url} answered ${res.status}`,
        }),
      );
    return Result.ok(res);
  });

const post = (url: string, body: unknown, errorType?: string) =>
  send(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(errorType ? { "lambda-runtime-function-error-type": errorType } : {}),
    },
    body: JSON.stringify(body),
  });

const nextInvocation = (base: string) =>
  Result.gen(async function* () {
    const url = `${base}/invocation/next`;
    const res = yield* Result.await(send(url));
    const id = res.headers.get("lambda-runtime-aws-request-id");
    if (!id)
      return Result.err(
        new RuntimeApiError({ url, message: "the event has no request id" }),
      );
    const trace = res.headers.get("lambda-runtime-trace-id");
    const event = yield* Result.await(
      Result.tryPromise({
        try: (): Promise<unknown> => res.json(),
        catch: (cause) =>
          new RuntimeApiError({ url, cause, message: "the event is not JSON" }),
      }),
    );
    return Result.ok({ id, trace, event });
  });

/** Runs the handler, and turns a throw into this invocation's error. */
const invoke = async (handler: Handler, event: unknown) => {
  const outcome = await Result.tryPromise({
    try: async () => handler(event),
    catch: (cause) =>
      new HandlerDefectError({
        cause,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  return outcome.andThen((result) => result);
};

const exitOn = (err: AnyTaggedError) => {
  console.error(err);
  process.exit(1);
};

export const runLambda = async (
  api: string,
  init: () => Result<Handler, AnyTaggedError>,
) => {
  const base = `http://${api}/${VERSION}/runtime`;

  // The models load here, in the init phase, once per environment. It is
  // part of each cold start, and warm invocations skip it.
  const started = init();
  if (started.isErr()) {
    console.error("init failed", started.error);
    const reported = await post(
      `${base}/init/error`,
      errorBody(started.error),
      "Runtime.InitError",
    );
    if (reported.isErr()) console.error(reported.error);
    process.exit(1);
  }
  const handler = started.value;

  for (;;) {
    const next = await nextInvocation(base);
    if (next.isErr()) return exitOn(next.error);
    const { id, trace, event } = next.value;
    if (trace) process.env._X_AMZN_TRACE_ID = trace;

    const result = await invoke(handler, event);
    if (result.isErr() && HandlerDefectError.is(result.error))
      console.error(result.error.cause);
    const posted = result.isOk()
      ? await post(`${base}/invocation/${id}/response`, result.value)
      : await post(
          `${base}/invocation/${id}/error`,
          errorBody(result.error),
          "Unhandled",
        );
    if (posted.isErr()) return exitOn(posted.error);
  }
};
