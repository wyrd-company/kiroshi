#!/usr/bin/env node
// Pushes a candidate container image tag to GHCR, waits for the registry to serve
// the pushed manifest with bounded exponential backoff, verifies that the served
// manifest digest matches the digest reported by `docker push`, and writes the
// verified digest to `--digest-file`.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_INITIAL_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 16000;
const DEFAULT_MAX_WAIT_MS = 60000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;

export function sha256Digest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Extracts the `sha256:<64-hex>` manifest digest reported by `docker push` for `tag`. */
export function parsePushedDigest(output, tag) {
  const text = String(output ?? "");
  const lines = text.split(/\r?\n/u).map((line) => line.trim());
  const tagPattern = new RegExp(`^${escapeRegExp(tag)}:\\s+digest:\\s+(sha256:[0-9a-f]{64})\\b`, "iu");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(tagPattern);
    if (match) return match[1].toLowerCase();
  }
  const fallbackPattern = /\bdigest:\s+(sha256:[0-9a-f]{64})\s+size:\s+\d+\b/iu;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(fallbackPattern);
    if (match) return match[1].toLowerCase();
  }
  return null;
}

/** Returns true when a manifest lookup error indicates the tag is not visible yet or timed out. */
export function isMissingManifestError(message) {
  const text = String(message ?? "");
  return /\bnot found\b|\bmanifest[_\s]+unknown\b|\b404\b|\btimed out\b/iu.test(text);
}

function runCommand(command, args, { streamOutput = false, timeoutMs = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let killTimer = null;
    let timeoutTimer = null;

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
      if (streamOutput) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
      if (streamOutput) process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      clearTimers();
      rejectPromise(error);
    });
    child.on("close", (code, signal) => {
      clearTimers();
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks);
      if (timedOut) {
        rejectPromise(new Error(`${command} ${args.join(" ")} timed out after ${timeoutMs}ms`));
        return;
      }
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      const detail = stderr.toString("utf8").trim() || stdout.toString("utf8").trim();
      const status = signal ? `signal ${signal}` : `exit code ${code}`;
      rejectPromise(new Error(`${command} ${args.join(" ")} failed (${status})${detail ? `: ${detail}` : ""}`));
    });
  });
}

async function defaultPushImage(ref, tag) {
  const { stdout, stderr } = await runCommand("docker", ["push", ref], { streamOutput: true });
  const combined = `${stdout.toString("utf8")}\n${stderr.toString("utf8")}`;
  const digest = parsePushedDigest(combined, tag);
  if (!digest) {
    throw new Error(`docker push ${ref} succeeded without reporting a sha256 manifest digest.`);
  }
  return digest;
}

async function defaultInspectManifest(ref, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  const { stdout } = await runCommand("docker", ["buildx", "imagetools", "inspect", "--raw", ref], {
    timeoutMs,
  });
  return stdout;
}

/**
 * Polls for a pushed candidate manifest until the registry serves it, retrying
 * missing-manifest errors with bounded exponential backoff, and verifies that
 * the served raw manifest SHA-256 matches `expectedDigest`.
 */
export async function waitForCandidateManifest({
  ref,
  expectedDigest,
  inspectManifest = defaultInspectManifest,
  sleep = (ms) => delay(ms),
  now = () => Date.now(),
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  log = (message) => process.stderr.write(`${message}\n`),
}) {
  if (!ref) throw new Error("Candidate image reference is required.");
  if (!DIGEST_RE.test(expectedDigest ?? "")) {
    throw new Error(`Expected a sha256:<64-hex> push digest, got "${expectedDigest ?? ""}".`);
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer, got ${maxAttempts}.`);
  }
  if (!Number.isFinite(initialDelayMs) || initialDelayMs < 0) {
    throw new Error(`initialDelayMs must be non-negative, got ${initialDelayMs}.`);
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < initialDelayMs) {
    throw new Error(`maxDelayMs (${maxDelayMs}) must be >= initialDelayMs (${initialDelayMs}).`);
  }
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) {
    throw new Error(`maxWaitMs must be non-negative, got ${maxWaitMs}.`);
  }
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error(`requestTimeoutMs must be positive, got ${requestTimeoutMs}.`);
  }

  const startedAt = now();
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const elapsedBeforeAttempt = Math.max(0, now() - startedAt);
    const remainingBeforeAttempt = maxWaitMs > 0 ? Math.max(1, maxWaitMs - elapsedBeforeAttempt) : requestTimeoutMs;
    const attemptTimeoutMs = Math.min(requestTimeoutMs, remainingBeforeAttempt);
    try {
      const raw = await inspectManifest(ref, { timeoutMs: attemptTimeoutMs });
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? "");
      if (bytes.length === 0) {
        throw new Error(`Candidate manifest ${ref} returned an empty response.`);
      }
      const returnedDigest = sha256Digest(bytes);
      if (returnedDigest !== expectedDigest) {
        throw new Error(
          `Digest mismatch for ${ref}: docker push reported ${expectedDigest}, but registry manifest resolved to ${returnedDigest}.`,
        );
      }
      return {
        ref,
        digest: returnedDigest,
        attempts: attempt,
        elapsedMs: Math.max(0, now() - startedAt),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isMissingManifestError(message)) {
        throw error;
      }
      lastError = message;
      const elapsedMs = Math.max(0, now() - startedAt);
      const remainingMs = maxWaitMs - elapsedMs;
      if (attempt >= maxAttempts || remainingMs <= 0) {
        throw new Error(
          `Candidate manifest ${ref} was still not visible after ${attempt} attempt${attempt === 1 ? "" : "s"} (${elapsedMs}ms): ${lastError}`,
        );
      }
      const backoffMs = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs);
      const waitMs = Math.min(backoffMs, remainingMs);
      log(
        `Candidate manifest ${ref} not visible yet (attempt ${attempt}/${maxAttempts}); retrying in ${waitMs}ms...`,
      );
      await sleep(waitMs);
    }
  }

  throw new Error(`Candidate manifest ${ref} was still not visible: ${lastError ?? "unknown error"}`);
}

export async function pushAndVerifyCandidateImage({
  image,
  tag,
  digestFile,
  pushImage = defaultPushImage,
  inspectManifest = defaultInspectManifest,
  sleep = (ms) => delay(ms),
  now = () => Date.now(),
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  log = (message) => process.stderr.write(`${message}\n`),
}) {
  if (!image || !tag || !digestFile) {
    throw new Error("--image, --tag, and --digest-file are required.");
  }
  if (!tag.startsWith("candidate-")) {
    throw new Error(`Refusing to push non-candidate tag "${tag}" from build-image action.`);
  }
  const ref = `${image}:${tag}`;
  const pushedDigest = await pushImage(ref, tag);
  if (!DIGEST_RE.test(pushedDigest ?? "")) {
    throw new Error(`Push of ${ref} returned an invalid digest "${pushedDigest ?? ""}".`);
  }
  const verified = await waitForCandidateManifest({
    ref,
    expectedDigest: pushedDigest,
    inspectManifest,
    sleep,
    now,
    maxAttempts,
    initialDelayMs,
    maxDelayMs,
    maxWaitMs,
    log,
  });
  writeFileSync(resolve(digestFile), `${verified.digest}\n`, "utf8");
  return verified;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      image: { type: "string" },
      tag: { type: "string" },
      "digest-file": { type: "string" },
      "max-attempts": { type: "string" },
      "initial-delay-ms": { type: "string" },
      "max-delay-ms": { type: "string" },
      "max-wait-ms": { type: "string" },
    },
  });
  const parseOptionalInt = (raw, fallback) => (raw === undefined ? fallback : Number(raw));
  pushAndVerifyCandidateImage({
    image: values.image,
    tag: values.tag,
    digestFile: values["digest-file"],
    maxAttempts: parseOptionalInt(values["max-attempts"], DEFAULT_MAX_ATTEMPTS),
    initialDelayMs: parseOptionalInt(values["initial-delay-ms"], DEFAULT_INITIAL_DELAY_MS),
    maxDelayMs: parseOptionalInt(values["max-delay-ms"], DEFAULT_MAX_DELAY_MS),
    maxWaitMs: parseOptionalInt(values["max-wait-ms"], DEFAULT_MAX_WAIT_MS),
  })
    .then((result) => {
      process.stdout.write(
        `Pushed candidate image ${result.ref} -> ${result.digest} (verified in ${result.attempts} attempt${result.attempts === 1 ? "" : "s"})\n`,
      );
    })
    .catch((error) => {
      process.stderr.write(`push-candidate-image: ${error.message}\n`);
      process.exit(1);
    });
}
