/**
 * Builds a zip a user can drop straight into a pixel-agents
 * `externalAssetDirectories` entry (#119) — the single shared builder behind
 * both `GET /api/v1/assets/:assetId/download` and
 * `GET /api/v1/assets/download?ids=...` (routes.ts), so "download one" is
 * just "download a selection of one".
 *
 * pixel-agents' own external-asset loader (`~/pixel-agents`,
 * `server/src/assetLoader.ts`, `docs/external-assets.md` — verified against
 * that repo directly, read-only reference) requires a strict, fixed layout
 * that does NOT match what `custom_assets.rawZip` stores (that column is the
 * *upload* format, which accepts either a flat or nested layout — see
 * `docs/custom-asset-zip-contract.md`). So this regenerates every file from
 * the DB's decoded `manifest`/`sprites` columns instead of repackaging
 * `rawZip` (owner decision, #119):
 *
 *   assets/furniture/<assetId>/manifest.json + <leafId>.png per variant
 *   assets/pets/<assetId>/manifest.json + pet.png
 *   assets/characters/char_N.png            (flat, sequential, no manifest —
 *                                             pixel-agents has no id/name
 *                                             concept for external characters
 *                                             at all, so one is not written)
 *   character-profiles/<assetId>.json       (a character published as a
 *                                             profile, `decodeProfile.ts`: its
 *                                             config for the Characters view's
 *                                             "Load config", beside the sheet
 *                                             above, which still works as an
 *                                             external character as it is)
 *
 * Furniture is the interesting case: `custom_assets.manifest` stores the
 * *flattened* leaves (`FlattenedAsset[]`, one per rotation/state/animation
 * variant — the original nested manifest tree an uploader wrote is not kept
 * anywhere), but pixel-agents' loader needs the *nested* `FurnitureManifest`
 * shape back (`manifest.ts`'s `ManifestAsset`/`ManifestGroup`). This
 * reconstructs one by grouping neighbouring leaves first by `rotationScheme`, then by
 * `animationGroup` — the two fields that can only be reproduced by an
 * ancestor `ManifestGroup` (they have no leaf-level equivalent in
 * `ManifestAsset`), everything else (`orientation`/`state`/`mirrorSide`/
 * `frame`) is stamped directly on each leaf, which `flattenManifest` always
 * prefers over anything inherited. This targets what this system's own
 * upload/flatten pipeline actually produces (a root-level rotation group of
 * flat leaves, or a single plain asset — the only shapes
 * `decode.test.ts`/`customAssetContract.test.ts` exercise today) while still
 * handling `animation`-groupType assets correctly, since the manifest schema
 * allows them even though no current fixture uses one.
 */

import JSZip from 'jszip';

import type * as schema from '../db/schema.js';
import { type CharacterFrames,encodeCharacterSheet } from './decodeCharacter.js';
import { encodePetSheet, type PetFrames } from './decodePet.js';
import { profileOf } from './decodeProfile.js';
import type { FlattenedAsset, FurnitureManifest, ManifestAsset, ManifestGroup, ManifestNode } from './manifest.js';
import { encodeSpritePng } from './spritePng.js';

/** What an export needs of a row: everything in it is already public. Never `rawZip`. */
export type ExportableAsset = Pick<
  schema.CustomAsset,
  'assetId' | 'assetKind' | 'name' | 'category' | 'manifest' | 'sprites'
>;

function fileNameFor(leaf: FlattenedAsset): string {
  return `${leaf.id}.png`;
}

/**
 * `group` is what the enclosing node sets. A leaf without its own value there
 * states an empty one, or it would inherit the group's when flattened again:
 * a variant with an empty `orientation` in a group that has one is stored
 * with none at all.
 */
function leafToAssetNode(leaf: FlattenedAsset, group: { orientation?: string; state?: string } = {}): ManifestAsset {
  return {
    type: 'asset',
    id: leaf.id,
    file: fileNameFor(leaf),
    width: leaf.width,
    height: leaf.height,
    footprintW: leaf.footprintW,
    footprintH: leaf.footprintH,
    ...(leaf.orientation || group.orientation ? { orientation: leaf.orientation ?? '' } : {}),
    ...(leaf.state || group.state ? { state: leaf.state ?? '' } : {}),
    ...(leaf.mirrorSide ? { mirrorSide: true } : {}),
    ...(leaf.frame !== undefined ? { frame: leaf.frame } : {}),
  };
}

/** Splits leaves into runs that share a key, so flattening them again keeps their order. */
function runsBy(leaves: FlattenedAsset[], key: (leaf: FlattenedAsset) => string): [string, FlattenedAsset[]][] {
  const runs: [string, FlattenedAsset[]][] = [];
  for (const leaf of leaves) {
    const last = runs.at(-1);
    if (last?.[0] === key(leaf)) last[1].push(leaf);
    else runs.push([key(leaf), [leaf]]);
  }
  return runs;
}

/**
 * One `animationGroup` run → a `groupType: 'animation'` node.
 * `flattenManifest` recomputes that string as `<groupId>_<orientation>_<state>`
 * from the node's own two fields, so they are read back out of it: the
 * members' can differ. Neither reaches a member, which always states its own
 * when its group has one, even an empty one.
 */
function animationRunToNode(animationGroup: string, leaves: FlattenedAsset[]): ManifestGroup {
  const suffix = animationGroup.slice((leaves[0]?.groupId.length ?? 0) + 1);
  const split = suffix.startsWith('_') ? 0 : suffix.lastIndexOf('_');
  const inMembersCase = (value: string, field: 'orientation' | 'state') =>
    leaves.find((leaf) => leaf[field]?.toUpperCase() === value)?.[field] ?? value;
  const orientation = inMembersCase(suffix.slice(0, split), 'orientation');
  const state = inMembersCase(suffix.slice(split + 1), 'state');
  return {
    type: 'group',
    groupType: 'animation',
    ...(orientation ? { orientation } : {}),
    ...(state ? { state } : {}),
    members: leaves.map((leaf) => leafToAssetNode(leaf, { orientation, state })),
  };
}

function rotationRunMembers(leaves: FlattenedAsset[]): ManifestNode[] {
  return runsBy(leaves, (leaf) => leaf.animationGroup ?? '').flatMap<ManifestNode>(([animationGroup, run]) =>
    animationGroup ? [animationRunToNode(animationGroup, run)] : run.map((leaf) => leafToAssetNode(leaf)),
  );
}

function buildFurnitureManifest(asset: ExportableAsset): FurnitureManifest {
  const leaves = asset.manifest as FlattenedAsset[];
  const first = leaves[0] as FlattenedAsset;

  const base = {
    id: asset.assetId,
    name: asset.name,
    category: asset.category ?? '',
    canPlaceOnWalls: first.canPlaceOnWalls,
    canPlaceOnSurfaces: first.canPlaceOnSurfaces ?? false,
    backgroundTiles: first.backgroundTiles ?? 0,
  };

  // A lone leaf with nothing the docs' "simple asset" form has no field for.
  const only = leafToAssetNode(first);
  const isSimple =
    first.id === asset.assetId &&
    !first.rotationScheme &&
    !first.animationGroup &&
    !only.orientation &&
    !only.state &&
    !only.mirrorSide &&
    only.frame === undefined;
  if (leaves.length === 1 && isSimple) {
    return {
      ...base,
      type: 'asset',
      file: only.file,
      width: only.width,
      height: only.height,
      footprintW: only.footprintW,
      footprintH: only.footprintH,
    };
  }

  const rotationRuns = runsBy(leaves, (leaf) => leaf.rotationScheme ?? '');

  // The common case (one uniform rotationScheme, or none at all) — that one
  // run IS the root group, not wrapped inside a second one.
  if (rotationRuns.length === 1) {
    const [scheme, run] = rotationRuns[0] as [string, FlattenedAsset[]];
    return {
      ...base,
      type: 'group',
      groupType: 'rotation',
      ...(scheme ? { rotationScheme: scheme } : {}),
      members: rotationRunMembers(run),
    };
  }

  // Rare: leaves under this asset carry more than one distinct
  // rotationScheme (only reachable via a deeply nested original upload,
  // since `rotationScheme` can vary per-leaf — see the file header). Each
  // scheme becomes its own nested rotation group, sibling to any leaves with
  // no scheme at all.
  const topMembers: ManifestNode[] = [];
  for (const [scheme, run] of rotationRuns) {
    const members = rotationRunMembers(run);
    if (scheme === '') topMembers.push(...members);
    else topMembers.push({ type: 'group', groupType: 'rotation', rotationScheme: scheme, members });
  }
  return { ...base, type: 'group', groupType: 'rotation', members: topMembers };
}

function addFurniture(zip: JSZip, asset: ExportableAsset): void {
  const manifest = buildFurnitureManifest(asset);
  const folder = zip.folder(`assets/furniture/${asset.assetId}`);
  if (!folder) return;
  folder.file('manifest.json', JSON.stringify(manifest, null, 2));

  const sprites = asset.sprites as Record<string, string[][]>;
  for (const leaf of asset.manifest as FlattenedAsset[]) {
    const grid = sprites[leaf.id];
    if (!grid) continue;
    folder.file(fileNameFor(leaf), encodeSpritePng(grid));
  }
}

function addPet(zip: JSZip, asset: ExportableAsset): void {
  // decodePet.ts always writes a single-element manifest array (schema.ts's
  // own comment on `manifest`: "character and pet are always a
  // single-element array").
  const [entry] = asset.manifest as [{ id: string; name: string }];
  const frames = (asset.sprites as Record<string, PetFrames>)[entry.id];
  if (!frames) return;

  const folder = zip.folder(`assets/pets/${asset.assetId}`);
  if (!folder) return;
  folder.file('manifest.json', JSON.stringify({ id: entry.id, name: entry.name }, null, 2));
  folder.file('pet.png', encodePetSheet(frames));
}

function addCharacter(zip: JSZip, asset: ExportableAsset, index: number): void {
  // Same single-element-manifest invariant as addPet() above.
  const [entry] = asset.manifest as [{ id: string }];
  const frames = (asset.sprites as Record<string, CharacterFrames>)[entry.id];
  if (!frames) return;
  zip.file(`assets/characters/char_${index}.png`, encodeCharacterSheet(frames));
  const profile = profileOf(asset.manifest);
  if (profile) zip.file(`character-profiles/${asset.assetId}.json`, JSON.stringify(profile, null, 2));
}

/**
 * Builds the export zip for one or more custom assets, in the order given.
 * Character-kind assets are numbered sequentially (`char_0`, `char_1`, ...)
 * in that same order.
 */
export async function buildAssetsExportZip(assets: ExportableAsset[]): Promise<Buffer> {
  const zip = new JSZip();
  let characterIndex = 0;
  for (const asset of assets) {
    switch (asset.assetKind) {
      case 'furniture':
        addFurniture(zip, asset);
        break;
      case 'pet':
        addPet(zip, asset);
        break;
      case 'character':
        addCharacter(zip, asset, characterIndex);
        characterIndex += 1;
        break;
    }
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * One asset as a file `POST /api/v1/assets` accepts, holding only what the
 * site already publishes: what the admin backup stores (#151). Furniture and
 * pets are the download as it is. A character's download cannot be uploaded
 * (see the file header: no id, no name), so its sheet gets a manifest, and a
 * character profile is the config `/profile.json` serves.
 *
 * Throws for a row that is damaged, where a download leaves out what is missing.
 */
export async function buildAssetUpload(asset: ExportableAsset): Promise<{ extension: 'zip' | 'json'; bytes: Buffer }> {
  // Not indented: pixel edits could otherwise push it past MAX_PROFILE_BYTES.
  const profile = asset.assetKind === 'character' ? profileOf(asset.manifest) : null;
  if (profile) return { extension: 'json', bytes: Buffer.from(JSON.stringify(profile)) };

  const entries = asset.manifest as { id: string }[];
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('its manifest has no variants');
  const sprites = asset.sprites as Record<string, unknown> | null;
  for (const { id } of entries) {
    const sprite = sprites?.[id];
    if (!sprite || (Array.isArray(sprite) && sprite.length === 0)) throw new Error(`the sprite of ${id} is missing`);
  }
  if (asset.assetKind !== 'character') return { extension: 'zip', bytes: await buildAssetsExportZip([asset]) };

  const zip = new JSZip();
  addCharacter(zip, asset, 0);
  zip.file('assets/characters/manifest.json', JSON.stringify({ id: asset.assetId, name: asset.name }, null, 2));
  return { extension: 'zip', bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) };
}
