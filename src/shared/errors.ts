import { z } from 'zod';

const tokens = z.int().nonnegative();
// Pi's input excludes both cache reads and writes. Output includes reasoning.
export const usageSchema = z.object({
  input: tokens, output: tokens,
  cacheRead: tokens.optional(), cacheWrite: tokens.optional(),
  totalTokens: tokens.optional(), cacheReported: z.boolean().optional(),
});
export type TokenUsage = z.infer<typeof usageSchema>;

export class BridgeError extends Error {
  readonly code: string;
  readonly usage?: TokenUsage;

  constructor(code: string, message: string, usage?: TokenUsage) {
    super(message);
    this.code = code;
    this.usage = usage;
  }
}

export class InputError extends Error {}
