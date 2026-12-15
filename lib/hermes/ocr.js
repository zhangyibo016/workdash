/**
 * lib/hermes/ocr.js — best-effort image → text, used as the non-vision fallback.
 *
 * The agent hands images to the model as MCP image content blocks. If that
 * model can't see, the picture is otherwise a black box. On macOS the built-in
 * Vision framework can OCR Chinese + English offline, so we compile a tiny
 * helper once (cached in the temp dir) and shell out to it. Any failure —
 * non-macOS, missing toolchain, unreadable image, timeout — degrades to an
 * empty string so callers can just ignore it.
 *
 * The Swift source is embedded (not shipped as a file) so it survives Next's
 * standalone bundling, which would not trace a .swift asset on its own.
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const OCR_SOURCE = String.raw`import Foundation
import Vision
import AppKit

let arguments = CommandLine.arguments
guard arguments.count >= 2 else { exit(2) }
guard let image = NSImage(contentsOfFile: arguments[1]) else { exit(3) }
var rect = NSRect(origin: .zero, size: image.size)
guard let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else { exit(4) }

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
  try handler.perform([request])
} catch {
  exit(5)
}
for observation in request.results ?? [] {
  if let candidate = observation.topCandidates(1).first {
    print(candidate.string)
  }
}
`;

const CACHE_DIR = path.join(os.tmpdir(), 'workdash-ocr');
const BIN_PATH = path.join(CACHE_DIR, 'vision_ocr');
const SRC_PATH = path.join(CACHE_DIR, 'vision_ocr.swift');
const COMPILE_TIMEOUT_MS = 90_000;
const OCR_TIMEOUT_MS = 30_000;
const MAX_OCR_BYTES = 30 * 1024 * 1024;

let ensurePromise = null;

function ensureBinary() {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  if (ensurePromise) return ensurePromise;
  ensurePromise = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    let stale = true;
    try {
      stale = fs.statSync(BIN_PATH).mtimeMs < fs.statSync(SRC_PATH).mtimeMs;
    } catch {
      stale = true;
    }
    if (stale) {
      fs.writeFileSync(SRC_PATH, OCR_SOURCE);
      const tmpBin = `${BIN_PATH}.${process.pid}.tmp`;
      await execFileAsync('swiftc', ['-O', '-o', tmpBin, SRC_PATH], {
        timeout: COMPILE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      });
      fs.renameSync(tmpBin, BIN_PATH);
    }
    return BIN_PATH;
  })().catch((error) => {
    // Let a later call retry a transient compile failure.
    ensurePromise = null;
    throw error;
  });
  return ensurePromise;
}

function safeExtension(extension) {
  const value = String(extension || 'png').replace(/^\./, '').toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(value) ? value : 'png';
}

/**
 * OCR an image buffer. Resolves to recognised text (possibly '') and never
 * throws — an empty string means "couldn't read it here, fall back to asking
 * the user or a vision model".
 */
export async function ocrImage(buffer, { extension = 'png' } = {}) {
  if (process.platform !== 'darwin') return '';
  if (!buffer || !buffer.length || buffer.length > MAX_OCR_BYTES) return '';

  let bin;
  try {
    bin = await ensureBinary();
  } catch {
    return '';
  }
  if (!bin) return '';

  const tmp = path.join(
    CACHE_DIR,
    `in-${crypto.randomBytes(8).toString('hex')}.${safeExtension(extension)}`,
  );
  try {
    fs.writeFileSync(tmp, buffer);
    const { stdout } = await execFileAsync(bin, [tmp], {
      timeout: OCR_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return String(stdout || '').trim();
  } catch {
    return '';
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
