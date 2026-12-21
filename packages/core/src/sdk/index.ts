/**
 * @disco/core/sdk - Type-only AI SDK compatibility exports
 *
 * Runtime SDK loading belongs exclusively to the managed integration loader.
 * Keeping this entrypoint type-only prevents importing an unselected package
 * merely because a shared executor or daemon module was loaded.
 */

// Codex SDK - direct type exports for convenience
export type { CodexOptions, Input as CodexInput, Thread, ThreadItem } from '@openai/codex-sdk';
