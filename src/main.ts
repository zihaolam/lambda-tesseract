/**
 * The entry point. Inside Lambda (`AWS_LAMBDA_RUNTIME_API` is set) it runs
 * the Runtime API loop; anywhere else it serves HTTP on `PORT`.
 *
 * Settings, all optional:
 *   TESSERACT_LANGS   languages joined by "+"          (default eng+msa)
 *   TESSERACT_PSM     page segmentation mode            (default 3, AUTO)
 *   TESSDATA_PREFIX   the tessdata directory            (default: the library's)
 *   OMP_THREAD_LIMIT  threads for one page; keep it 1  (set in the Dockerfile)
 *   PORT              the HTTP port outside Lambda     (default 8080)
 */
import { Result, TaggedError } from "better-result";
import { handle } from "./handler";
import { runLambda } from "./runtime";
import { serve } from "./server";
import { PageSegMode, TesseractEngine } from "./tesseract";

/** A setting has a value the engine cannot use. */
export class ConfigError extends TaggedError("ConfigError")<{
  name: string;
  value: string;
  message: string;
}> {}

const PSM_VALUES = Object.values(PageSegMode);

const readPsm = () => {
  const raw = process.env.TESSERACT_PSM;
  if (raw === undefined || raw === "") return Result.ok(PageSegMode.AUTO);
  const psm = PSM_VALUES.find((value) => value === Number(raw));
  return psm === undefined
    ? Result.err(
        new ConfigError({
          name: "TESSERACT_PSM",
          value: raw,
          message: `TESSERACT_PSM must be one of ${PSM_VALUES.join(", ")}, not "${raw}"`,
        }),
      )
    : Result.ok(psm);
};

const startEngine = () =>
  Result.gen(function* () {
    const pageSegMode = yield* readPsm();
    const engine = yield* TesseractEngine.create({
      languages: process.env.TESSERACT_LANGS || undefined,
      pageSegMode,
    });
    return Result.ok(engine);
  });

const lambdaApi = process.env.AWS_LAMBDA_RUNTIME_API;
if (lambdaApi) {
  await runLambda(lambdaApi, () =>
    startEngine().map((engine) => (event: unknown) => handle(engine, event)),
  );
} else {
  const started = startEngine();
  if (started.isErr()) {
    console.error(started.error.message);
    process.exit(1);
  }
  const engine = started.value;
  const port = Number(process.env.PORT) || 8080;
  serve(engine, port);
  console.log(`${engine.name} on http://localhost:${port}/recognize`);
}
