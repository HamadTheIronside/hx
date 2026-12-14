// Injected at build time (scripts/build.ts): bun build --define HX_VERSION='"2026.12.10-abc1234"'
declare const HX_VERSION: string | undefined;
// Where this build downloads updates from, e.g. "http://hx.example.com" (site.json hostnames.hx).
declare const HX_DIST_URL: string | undefined;

declare const HX_BUNDLED: boolean | undefined;
declare const HX_TRANSITION: boolean | undefined;

export const BUNDLED = typeof HX_BUNDLED === "boolean" && HX_BUNDLED;
export const TRANSITION = typeof HX_TRANSITION === "boolean" && HX_TRANSITION;

export const VERSION: string = typeof HX_VERSION === "string" ? HX_VERSION : "dev";
export const DIST_URL: string = typeof HX_DIST_URL === "string" ? HX_DIST_URL : "";
