/** Types for `integrate-share-extension.mjs`, for the tests that import it. */

export interface ShareTargetSource {
  path: string;
  buildPhase?: string;
  type?: string;
}

export const APP_GROUP: string;
export const ICLOUD_CONTAINER: string;
export const BG_REFRESH_IDENTIFIER: string;
export const ICLOUD_ENTITLEMENTS: Record<string, string[]>;
export const USAGE_DESCRIPTIONS: Record<string, string>;
export const SHARE_TARGET: {
  sources: ShareTargetSource[];
  entitlements: { path: string; properties: Record<string, string[]> };
  settings: { base: Record<string, string | string[]> };
  [key: string]: unknown;
};

export function patchProjectYml(
  text: string,
  context: { marketingVersion: string; lprojs: string[] },
): string;

/** The flattened RGB PNG, or `null` when the image has no alpha channel. */
export function flattenPngAlpha(png: Buffer): Buffer | null;
