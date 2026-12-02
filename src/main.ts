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
import { handle } from "./handler";
import { runLambda } from "./runtime";
import { serve } from "./server";
import { PageSegMode, TesseractEngine, tesseractVersion } from "./tesseract";

const PSM_VALUES = new Set<number>(Object.values(PageSegMode));

const readPsm = () => {
  const raw = process.env.TESSERACT_PSM;
  if (raw === undefined || raw === "") return PageSegMode.AUTO;
  const psm = Number(raw);
  if (!PSM_VALUES.has(psm))
    throw new Error(
      `TESSERACT_PSM must be one of ${[...PSM_VALUES].join(", ")}, not "${raw}"`,
    );
  return psm as PageSegMode;
};

const start = () => {
  const languages = process.env.TESSERACT_LANGS ?? "eng+msa";
  const psm = readPsm();
  const engine = new TesseractEngine(languages, undefined, psm);
  const engineName = `tesseract@${tesseractVersion()}/${languages}/psm${psm}`;
  return { engine, engineName };
};

const lambdaApi = process.env.AWS_LAMBDA_RUNTIME_API;
if (lambdaApi) {
  await runLambda(lambdaApi, () => {
    const { engine, engineName } = start();
    return (event) => handle(engine, engineName, event);
  });
} else {
  const { engine, engineName } = start();
  const port = Number(process.env.PORT) || 8080;
  serve(engine, engineName, port);
  console.log(`${engineName} on http://localhost:${port}/recognize`);
}
