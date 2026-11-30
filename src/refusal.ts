import * as E from "./ebml.ts";
import { abortReason } from "./io/abort.ts";
import { RefusalError } from "./vocabulary.ts";

export function refusalOf(cause: unknown, signal: AbortSignal | undefined): RefusalError | null {
  if (abortReason(signal) !== null) return new RefusalError("cancelled");
  if (cause instanceof RefusalError) return cause;
  if (E.isGrammarError(cause)) return new RefusalError("malformed");
  return null;
}
