// Public discovery never resolves a hash locally, including on a fleet cache hit.
import type { EmbeddedDocuments, OpenApiDoc } from "./types.ts";

export const embeddedFor = async (_node: string, _hash: string): Promise<OpenApiDoc | undefined> => undefined;
// No documents at all: callers iterate the entries, and the fleet-only names are never read in this build.
export const embeddedDocuments = async (): Promise<EmbeddedDocuments> => ({}) as EmbeddedDocuments;
