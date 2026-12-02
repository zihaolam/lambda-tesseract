/**
 * Turns Tesseract's TSV into words with boxes.
 *
 * The output has the same shape as `LayoutWord` in lawdify-insurance
 * (`ocr/layout.ts`): a box as fractions of the image, rounded to 4 places,
 * so it lands on the word at any size the viewer draws the page; the
 * confidence as a whole number; and `line`, the index of the Tesseract line
 * over the whole page. A line with no kept word still takes an index, the
 * same as the Tesseract.js walk in core, so the two engines number lines the
 * same way.
 *
 * TSV columns: level page_num block_num par_num line_num word_num
 *              left top width height conf text
 * Levels: 1 page, 2 block, 3 paragraph, 4 line, 5 word.
 */
import { Result, TaggedError } from "better-result";

export interface Word {
  text: string;
  /** [x0, y0, x1, y1] as fractions of the image. */
  box: [number, number, number, number];
  /** 0–100. */
  conf: number;
  /** The Tesseract line, counted from 0 over the whole page. */
  line: number;
}

export interface PageLayout {
  width: number;
  height: number;
  words: Word[];
  /** The mean word confidence, 0–100; null when the page has no words. */
  meanConfidence: number | null;
}

/** The TSV is not in the shape Tesseract writes, so any box made from it
 * would be wrong. */
export class TsvParseError extends TaggedError("TsvParseError")<{
  message: string;
}> {}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

const LEVEL_PAGE = 1;
const LEVEL_LINE = 4;
const LEVEL_WORD = 5;
const COLUMNS = 12;

export const parseTsv = (tsv: string) => {
  let width = 0;
  let height = 0;
  let line = -1;
  const words: Word[] = [];
  let confSum = 0;

  for (const row of tsv.split("\n")) {
    if (row === "" || row.startsWith("level\t")) continue;
    const cols = row.split("\t");
    // The text is the last column and has no tab in it, but keep any extra
    // columns with the text rather than drop them.
    if (cols.length < COLUMNS)
      return Result.err(
        new TsvParseError({
          message: `a TSV row has ${cols.length} columns: ${row}`,
        }),
      );
    const level = Number(cols[0]);
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const w = Number(cols[8]);
    const h = Number(cols[9]);

    if (level === LEVEL_PAGE) {
      width = w;
      height = h;
    } else if (level === LEVEL_LINE) {
      line++;
    } else if (level === LEVEL_WORD) {
      const text = cols.slice(11).join("\t").trim();
      if (!text) continue;
      if (width === 0 || height === 0)
        return Result.err(
          new TsvParseError({ message: "a word came before the page row" }),
        );
      const conf = Math.round(Number(cols[10]));
      words.push({
        text,
        box: [
          round4(left / width),
          round4(top / height),
          round4((left + w) / width),
          round4((top + h) / height),
        ],
        conf,
        line: Math.max(line, 0),
      });
      confSum += Number(cols[10]);
    }
  }

  if (width === 0 || height === 0)
    return Result.err(
      new TsvParseError({ message: "the TSV has no page row" }),
    );

  const page: PageLayout = {
    width,
    height,
    words,
    meanConfidence: words.length > 0 ? confSum / words.length : null,
  };
  return Result.ok(page);
};
