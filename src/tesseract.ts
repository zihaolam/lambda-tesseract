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

export class TesseractError extends Error {
  override name = "TesseractError";
}

/**
 * The library names are sonames, so the dynamic loader finds them on x86_64
 * and on arm64 without a path. Leptonica renamed its library in 1.83
 * (`liblept.so.5` → `libleptonica.so.6`), so try both. Set TESSERACT_LIB or
 * LEPTONICA_LIB to override.
 */
const firstThatOpens = <T>(names: string[], open: (name: string) => T) => {
  const errors: string[] = [];
  for (const name of names) {
    try {
      return open(name);
    } catch (err) {
      errors.push(
        `${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  throw new TesseractError(`could not load a library:\n${errors.join("\n")}`);
};

const envList = (name: string, fallback: string[]) => {
  const value = process.env[name];
  return value ? [value] : fallback;
};

const tess = firstThatOpens(
  envList("TESSERACT_LIB", ["libtesseract.so.5"]),
  (lib) =>
    dlopen(lib, {
      TessVersion: { args: [], returns: "ptr" },
      TessBaseAPICreate: { args: [], returns: "ptr" },
      TessBaseAPIDelete: { args: ["ptr"], returns: "void" },
      TessBaseAPIInit2: { args: ["ptr", "ptr", "ptr", "i32"], returns: "i32" },
      TessBaseAPISetPageSegMode: { args: ["ptr", "i32"], returns: "void" },
      TessBaseAPISetImage2: { args: ["ptr", "ptr"], returns: "void" },
      TessBaseAPIRecognize: { args: ["ptr", "ptr"], returns: "i32" },
      TessBaseAPIGetTsvText: { args: ["ptr", "i32"], returns: "ptr" },
      TessBaseAPIClear: { args: ["ptr"], returns: "void" },
      TessDeleteText: { args: ["ptr"], returns: "void" },
    }),
);

const lept = firstThatOpens(
  envList("LEPTONICA_LIB", ["liblept.so.5", "libleptonica.so.6"]),
  (lib) =>
    dlopen(lib, {
      pixReadMem: { args: ["ptr", "u64"], returns: "ptr" },
      pixDestroy: { args: ["ptr"], returns: "void" },
    }),
);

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

/** A returned pointer, or an error naming the call that returned null. The
 * Bun types allow a `bigint` pointer; Bun returns a number, so a bigint here
 * would be a Bun change worth failing on. */
const pointerFrom = (value: Pointer | bigint | null, call: string) => {
  if (value === null || value === 0)
    throw new TesseractError(`${call} returned null`);
  if (typeof value === "bigint")
    throw new TesseractError(`${call} returned a bigint pointer`);
  return value;
};

export const tesseractVersion = () => {
  const version = tess.symbols.TessVersion();
  return typeof version === "number" && version !== 0
    ? new CString(version).toString()
    : "unknown";
};

export class TesseractEngine {
  #api: Pointer;
  #disposed = false;

  /**
   * Loads the language models. This is the slow step, so make one engine per
   * process, at module scope, outside the handler.
   *
   * @param languages Tesseract language codes joined by `+`.
   * @param dataPath  The tessdata directory. `null` uses `TESSDATA_PREFIX`
   *                  or the path compiled into the library.
   * @param pageSegMode How Tesseract splits the page into blocks.
   */
  constructor(
    readonly languages = "eng+msa",
    dataPath: string | null = process.env.TESSDATA_PREFIX ?? null,
    readonly pageSegMode: PageSegMode = PageSegMode.AUTO,
  ) {
    const api = pointerFrom(
      tess.symbols.TessBaseAPICreate(),
      "TessBaseAPICreate",
    );
    this.#api = api;
    const pathArg = dataPath === null ? null : ptr(cstr(dataPath));
    const status = tess.symbols.TessBaseAPIInit2(
      api,
      pathArg,
      ptr(cstr(languages)),
      OEM_LSTM_ONLY,
    );
    if (status !== 0) {
      tess.symbols.TessBaseAPIDelete(api);
      throw new TesseractError(
        `Tesseract could not load "${languages}" (status ${status}). Check the tessdata path.`,
      );
    }
    tess.symbols.TessBaseAPISetPageSegMode(api, pageSegMode);
  }

  /** Reads one image (JPEG, PNG, TIFF, …) and returns Tesseract's TSV. */
  recognizeTsv(image: Uint8Array) {
    if (this.#disposed) throw new TesseractError("the engine is disposed");
    if (image.byteLength === 0) throw new TesseractError("the image is empty");

    const pix = lept.symbols.pixReadMem(ptr(image), image.byteLength);
    if (pix === null || pix === 0 || typeof pix === "bigint")
      throw new TesseractError("Leptonica could not decode the image");

    // pixDestroy takes a PIX** and sets it to null, so hold the pointer in
    // a one-slot array and pass the slot's address.
    const slot = new BigUint64Array([BigInt(pix)]);
    try {
      tess.symbols.TessBaseAPISetImage2(this.#api, pix);
      const status = tess.symbols.TessBaseAPIRecognize(this.#api, null);
      if (status !== 0)
        throw new TesseractError(`recognition failed (status ${status})`);
      const text = pointerFrom(
        tess.symbols.TessBaseAPIGetTsvText(this.#api, 0),
        "TessBaseAPIGetTsvText",
      );
      try {
        return new CString(text).toString();
      } finally {
        tess.symbols.TessDeleteText(text);
      }
    } finally {
      tess.symbols.TessBaseAPIClear(this.#api);
      lept.symbols.pixDestroy(ptr(slot));
    }
  }

  [Symbol.dispose]() {
    if (this.#disposed) return;
    this.#disposed = true;
    tess.symbols.TessBaseAPIDelete(this.#api);
  }
}
