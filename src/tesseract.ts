/**
 * Native Tesseract through its C API, called with `bun:ffi`.
 *
 * Why not the `tesseract` CLI: each CLI run loads the language models again
 * (about 0.16 s for eng+msa, on a page that takes about 1 s). Here the engine
 * loads them once per Lambda environment, and each warm invocation reuses
 * them. The image goes from memory to Leptonica (`pixReadMem`), so there are
 * no temp files.
 *
 * One engine reads one page at a time. A Lambda environment gets one
 * invocation at a time, so one engine per process is correct.
 */
import { CString, dlopen, ptr, type Pointer } from "bun:ffi";
import { type InferOk, Result, TaggedError } from "better-result";

/** No library name in the list could be opened. */
export class LibraryLoadError extends TaggedError("LibraryLoadError")<{
  libraries: string[];
  message: string;
}> {}

/** Tesseract could not load the language data. */
export class EngineInitError extends TaggedError("EngineInitError")<{
  languages: string;
  status: number;
  message: string;
}> {}

/** A C call returned a null pointer where it must return one. */
export class FfiCallError extends TaggedError("FfiCallError")<{
  call: string;
  message: string;
}> {}

export class EmptyImageError extends TaggedError("EmptyImageError")<{
  message: string;
}> {
  constructor() {
    super({ message: "the image is empty" });
  }
}

/** Leptonica could not read the bytes as an image. */
export class ImageDecodeError extends TaggedError("ImageDecodeError")<{
  bytes: number;
  message: string;
}> {
  constructor(args: { bytes: number }) {
    super({
      ...args,
      message: "the bytes are not an image Leptonica can read",
    });
  }
}

/** Tesseract read the image but its recognition step failed. */
export class RecognizeError extends TaggedError("RecognizeError")<{
  status: number;
  message: string;
}> {
  constructor(args: { status: number }) {
    super({ ...args, message: `recognition failed (status ${args.status})` });
  }
}

export type RecognizeTsvError =
  EmptyImageError | ImageDecodeError | RecognizeError | FfiCallError;

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const openTesseract = (lib: string) =>
  Result.try({
    try: () =>
      dlopen(lib, {
        TessVersion: { args: [], returns: "ptr" },
        TessBaseAPICreate: { args: [], returns: "ptr" },
        TessBaseAPIDelete: { args: ["ptr"], returns: "void" },
        TessBaseAPIInit2: {
          args: ["ptr", "ptr", "ptr", "i32"],
          returns: "i32",
        },
        TessBaseAPISetPageSegMode: { args: ["ptr", "i32"], returns: "void" },
        TessBaseAPISetImage2: { args: ["ptr", "ptr"], returns: "void" },
        TessBaseAPIRecognize: { args: ["ptr", "ptr"], returns: "i32" },
        TessBaseAPIGetTsvText: { args: ["ptr", "i32"], returns: "ptr" },
        TessBaseAPIClear: { args: ["ptr"], returns: "void" },
        TessDeleteText: { args: ["ptr"], returns: "void" },
      }),
    catch: messageOf,
  });

const openLeptonica = (lib: string) =>
  Result.try({
    try: () =>
      dlopen(lib, {
        pixReadMem: { args: ["ptr", "u64"], returns: "ptr" },
        pixDestroy: { args: ["ptr"], returns: "void" },
      }),
    catch: messageOf,
  });

type Tesseract = InferOk<ReturnType<typeof openTesseract>>;
type Leptonica = InferOk<ReturnType<typeof openLeptonica>>;

/**
 * The first library in `names` that opens. The names are sonames, so the
 * dynamic loader finds them on x86_64 and on arm64 without a path.
 */
const firstThatOpens = <T>(
  names: string[],
  open: (name: string) => Result<T, string>,
) => {
  const failures: string[] = [];
  for (const name of names) {
    const opened = open(name);
    if (opened.isOk()) return Result.ok(opened.value);
    failures.push(`${name}: ${opened.error}`);
  }
  return Result.err(
    new LibraryLoadError({
      libraries: names,
      message: `could not load a library:\n${failures.join("\n")}`,
    }),
  );
};

const envList = (name: string, fallback: string[]) => {
  const value = process.env[name];
  return value ? [value] : fallback;
};

/**
 * Leptonica renamed its library in 1.83 (`liblept.so.5` →
 * `libleptonica.so.6`), so try both. TESSERACT_LIB or LEPTONICA_LIB
 * overrides the list.
 */
const loadLibraries = () =>
  Result.gen(function* () {
    const tess = yield* firstThatOpens(
      envList("TESSERACT_LIB", ["libtesseract.so.5"]),
      openTesseract,
    );
    const lept = yield* firstThatOpens(
      envList("LEPTONICA_LIB", ["liblept.so.5", "libleptonica.so.6"]),
      openLeptonica,
    );
    return Result.ok({ tess, lept });
  });

/** `TessOcrEngineMode.OEM_LSTM_ONLY`: the same engine core uses today. */
const OEM_LSTM_ONLY = 1;

/**
 * `TessPageSegMode` values that make sense for a whole document page.
 *
 * The C API's default is SINGLE_BLOCK, and Tesseract.js keeps it. AUTO (the
 * CLI's default) finds the blocks itself, so it keeps a footnote or a second
 * column that SINGLE_BLOCK can lose. AUTO is the default here.
 */
export const PageSegMode = {
  AUTO: 3,
  SINGLE_COLUMN: 4,
  SINGLE_BLOCK: 6,
  SPARSE_TEXT: 11,
} as const;
export type PageSegMode = (typeof PageSegMode)[keyof typeof PageSegMode];

const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");

/**
 * A pointer a C call returned. The Bun types allow a `bigint` pointer, but
 * Bun returns a number, so a bigint is a Bun change: a defect, not a result.
 */
const pointerFrom = (value: Pointer | bigint | null, call: string) => {
  if (typeof value === "bigint")
    throw new TypeError(`${call} returned a bigint pointer`);
  return value === null || value === 0
    ? Result.err(new FfiCallError({ call, message: `${call} returned null` }))
    : Result.ok(value);
};

const versionOf = (tess: Tesseract) => {
  const version = tess.symbols.TessVersion();
  return typeof version === "number" && version !== 0
    ? new CString(version).toString()
    : "unknown";
};

export interface EngineOptions {
  /** Tesseract language codes joined by `+`. */
  languages?: string;
  /** The tessdata directory. Unset uses `TESSDATA_PREFIX`, then the path
   * compiled into the library. */
  dataPath?: string;
  /** How Tesseract splits the page into blocks. */
  pageSegMode?: PageSegMode;
}

export class TesseractEngine {
  #disposed = false;

  private constructor(
    private readonly tess: Tesseract,
    private readonly lept: Leptonica,
    private readonly api: Pointer,
    /** Names the engine, its version and settings, so a caller can tell
     * when a page was read by another engine and must be read again. */
    readonly name: string,
  ) {}

  /**
   * Opens the libraries and loads the language models. This is the slow
   * step, so make one engine per process, outside the handler.
   */
  static create = (options: EngineOptions = {}) =>
    Result.gen(function* () {
      const { tess, lept } = yield* loadLibraries();
      const languages = options.languages ?? "eng+msa";
      const pageSegMode = options.pageSegMode ?? PageSegMode.AUTO;
      const dataPath = options.dataPath ?? process.env.TESSDATA_PREFIX;
      const api = yield* pointerFrom(
        tess.symbols.TessBaseAPICreate(),
        "TessBaseAPICreate",
      );
      const pathArg = dataPath === undefined ? null : ptr(cstr(dataPath));
      const status = tess.symbols.TessBaseAPIInit2(
        api,
        pathArg,
        ptr(cstr(languages)),
        OEM_LSTM_ONLY,
      );
      if (status !== 0) {
        tess.symbols.TessBaseAPIDelete(api);
        return Result.err(
          new EngineInitError({
            languages,
            status,
            message: `Tesseract could not load "${languages}" (status ${status}). Check the tessdata path.`,
          }),
        );
      }
      tess.symbols.TessBaseAPISetPageSegMode(api, pageSegMode);
      const name = `tesseract@${versionOf(tess)}/${languages}/psm${pageSegMode}`;
      return Result.ok(new TesseractEngine(tess, lept, api, name));
    });

  /** Reads one image (JPEG, PNG, TIFF, …) and returns Tesseract's TSV. */
  recognizeTsv = (image: Uint8Array) => {
    if (this.#disposed)
      throw new Error("recognizeTsv was called on a disposed engine");
    if (image.byteLength === 0) return Result.err(new EmptyImageError());

    const { tess, lept, api } = this;
    const pix = lept.symbols.pixReadMem(ptr(image), image.byteLength);
    if (pix === null || pix === 0 || typeof pix === "bigint")
      return Result.err(new ImageDecodeError({ bytes: image.byteLength }));

    // Runs in reverse order on every return: free the TSV text, clear the
    // engine's page state, then destroy the image. pixDestroy takes a PIX**
    // and sets it to null, so it gets the address of a one-slot array.
    using cleanup = new DisposableStack();
    const slot = new BigUint64Array([BigInt(pix)]);
    cleanup.defer(() => lept.symbols.pixDestroy(ptr(slot)));
    cleanup.defer(() => tess.symbols.TessBaseAPIClear(api));

    tess.symbols.TessBaseAPISetImage2(api, pix);
    const status = tess.symbols.TessBaseAPIRecognize(api, null);
    if (status !== 0) return Result.err(new RecognizeError({ status }));

    const text = pointerFrom(
      tess.symbols.TessBaseAPIGetTsvText(api, 0),
      "TessBaseAPIGetTsvText",
    );
    if (text.isErr()) return text;
    cleanup.defer(() => tess.symbols.TessDeleteText(text.value));
    return Result.ok(new CString(text.value).toString());
  };

  [Symbol.dispose]() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.tess.symbols.TessBaseAPIDelete(this.api);
  }
}
