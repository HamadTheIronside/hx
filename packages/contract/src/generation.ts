/** Monotonic generation of the shipped hx operation catalog, shared by hosts and bundled clients.
 * Bump when a release changes the operation surface. Never order build IDs, hashes, or legacy manifests.
 * Dependency-free, so the public host build can advertise it. */
export const HX_CONTRACT_GENERATION = 1
