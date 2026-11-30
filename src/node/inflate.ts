import { inflateSync } from "node:zlib";
import type { Inflate } from "../io/source.ts";

export const inflateByZlib: Inflate = async (deflated, most) => {
  const zlibOptions = { maxOutputLength: most };
  const inflated = inflateSync(deflated, zlibOptions);
  return new Uint8Array(inflated);
};
