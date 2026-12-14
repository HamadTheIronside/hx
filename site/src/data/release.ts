// The site describes one hx version: the release tag it is built from. The release workflow builds hx, the SDK
// and this site from the same tag and passes it as HX_SITE_VERSION. A local build describes main as "dev".
const tag = process.env.HX_SITE_VERSION;
if (tag !== undefined && !/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/.test(tag)) throw new Error(`site: HX_SITE_VERSION ${tag} is not vX.Y.Z`);

/** The version this site describes, without the `v`; `dev` for a local build. */
export const version = tag ? tag.slice(1) : 'dev';
/** The Git ref to link source files at. */
export const ref = tag ?? 'main';
