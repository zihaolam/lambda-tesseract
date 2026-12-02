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
import { BadRequestError } from "./handler";

const VERSION = "2018-06-01";

const errorBody = (err: unknown) => ({
  errorType: err instanceof Error ? err.name : "Error",
  errorMessage: err instanceof Error ? err.message : String(err),
});

const post = (url: string, body: unknown, errorType?: string) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(errorType ? { "lambda-runtime-function-error-type": errorType } : {}),
    },
    body: JSON.stringify(body),
  });

export const runLambda = async (
  api: string,
  init: () => (event: unknown) => unknown,
) => {
  const base = `http://${api}/${VERSION}/runtime`;

  let handler: (event: unknown) => unknown;
  try {
    // The models load here, in the init phase, once per environment. It is
    // part of each cold start, and warm invocations skip it.
    handler = init();
  } catch (err) {
    console.error("init failed", err);
    await post(`${base}/init/error`, errorBody(err), "Runtime.InitError");
    process.exit(1);
  }

  for (;;) {
    const next = await fetch(`${base}/invocation/next`);
    const id = next.headers.get("lambda-runtime-aws-request-id");
    const trace = next.headers.get("lambda-runtime-trace-id");
    if (trace) process.env._X_AMZN_TRACE_ID = trace;
    if (!id) {
      console.error("the Runtime API sent an event with no request id");
      continue;
    }
    const event: unknown = await next.json();
    try {
      const result = await handler(event);
      await post(`${base}/invocation/${id}/response`, result);
    } catch (err) {
      if (!(err instanceof BadRequestError)) console.error(err);
      await post(`${base}/invocation/${id}/error`, errorBody(err), "Unhandled");
    }
  }
};
