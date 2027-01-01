import { z } from 'zod';

const tokens = z.int().nonnegative();
// Pi's input excludes both cache reads and writes. Output includes reasoning.
export const usageSchema = z.object({
  input: tokens, output: tokens, reasoningTokens: tokens.optional(),
  cacheRead: tokens.optional(), cacheWrite: tokens.optional(),
  totalTokens: tokens.optional(), cacheReported: z.boolean().optional(),
});
export type TokenUsage = z.infer<typeof usageSchema>;

// The bridge can carry status and a bounded retry hint, never a remote
// response body, exception message, URL, headers or credentials.
export const transportFailure = z.strictObject({
  kind: z.enum(['network','overload','api_error','rate_limit','timeout','interrupted','account','rejected','unknown']),
  status: z.int().min(100).max(599).optional(),
  retryAfterMs: z.int().min(0).max(86_400_000).optional(),
  retryable: z.boolean(),
});
export type TransportFailure = z.infer<typeof transportFailure>;

export class BridgeError extends Error {
  readonly code: string;
  readonly usage?: TokenUsage;

  constructor(code: string, message: string, usage?: TokenUsage, readonly transport?: TransportFailure) {
    super(message);
    this.code = code;
    this.usage = usage;
  }
}

export class InputError extends Error {}

// Raised only before /messages, never for a missing delivery receipt.
export class MaterialUploadRejected extends BridgeError {
  constructor() { super('QQ_MATERIAL','QQ Markdown image upload failed.'); }
}
export class ImageUploadRejected extends BridgeError {
  constructor() { super('QQ_UPLOAD_850019', 'QQ rejected the image format.'); }
}
