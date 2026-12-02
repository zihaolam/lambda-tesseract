# Native Tesseract for AWS Lambda (container image) — also runs as a plain
# HTTP server anywhere else.
#
# Build for Graviton (arm64 Lambda is ~20% cheaper per GB-second):
#   docker buildx build --platform linux/arm64 -t lambda-tesseract .
#
# Both stages use the same Debian release, so the compiled Bun binary finds
# the same glibc at run time.

ARG BUN_VERSION=1.4.5
ARG DEBIAN_RELEASE=bookworm

# --- build: one self-contained executable, so a cold start skips Bun's
# --- transpile step and the image needs no node_modules.
FROM oven/bun:${BUN_VERSION}-debian AS build
WORKDIR /src
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --production
COPY src ./src
RUN bun build --compile --minify src/main.ts --outfile /out/ocr

# --- run
FROM debian:${DEBIAN_RELEASE}-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr tesseract-ocr-eng tesseract-ocr-msa \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /out/ocr /usr/local/bin/ocr

# One thread for one page. Throughput comes from more Lambda environments
# (one page each), not from OpenMP inside one page, which scales poorly.
ENV OMP_THREAD_LIMIT=1 \
    TESSERACT_LANGS=eng+msa \
    TESSERACT_PSM=3

# Lambda runs the image as a non-root user with a read-only file system;
# the engine writes nothing, so neither matters.
ENTRYPOINT ["/usr/local/bin/ocr"]
