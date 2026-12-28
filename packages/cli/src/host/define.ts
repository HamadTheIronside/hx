import { WELL_KNOWN, checkProcedures, openApiDocument, pluginHash, withPlugins, type OpenApiDoc } from "@hx-exec/sdk";

export { WELL_KNOWN, checkProcedures, openApiDocument, pluginHash, withPlugins };

/** Changes when the set of procedures or their schemas change; the cli refetches the document then. No `-` (cache file names). */
export function contractHash(doc: OpenApiDoc): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(doc)).digest("hex").slice(0, 16);
}
