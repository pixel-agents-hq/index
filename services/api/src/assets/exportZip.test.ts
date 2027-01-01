import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

import { tinyPng } from '../test-support/assetZip.js';
import { decodeFurnitureZip } from './decode.js';
import { buildAssetsExportZip, type ExportableAsset } from './exportZip.js';
import type { FlattenedAsset } from './manifest.js';

const frame = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'asset', id, file: `${id}.png`, width: 16, height: 16, footprintW: 1, footprintH: 1, ...extra,
});

/** An animation that faces front and is on, with frames that say otherwise: one empty, one their own. */
async function uploadZip(): Promise<Buffer> {
  const members = [
    frame('LAMP_0', { frame: 0 }),
    frame('LAMP_1', { frame: 1, orientation: '', state: '' }),
    frame('LAMP_2', { frame: 2, orientation: 'side', state: 'off' }),
  ];
  const zip = new JSZip();
  zip.file(
    'manifest.json',
    JSON.stringify({
      id: 'LAMP',
      name: 'Lamp',
      category: 'decor',
      type: 'group',
      groupType: 'rotation',
      members: [{ type: 'group', groupType: 'animation', orientation: 'front', state: 'on', members }],
    }),
  );
  for (const { file } of members) zip.file(file, tinyPng(16, 16));
  return zip.generateAsync({ type: 'nodebuffer' });
}

const withoutFile = (leaves: FlattenedAsset[]) => leaves.map(({ file: _file, ...leaf }) => leaf);

describe('buildAssetsExportZip', () => {
  it('keeps an empty orientation and state in a group that sets both (#153)', async () => {
    const uploaded = await decodeFurnitureZip(await uploadZip(), () => false);
    expect(uploaded.manifest.map(({ orientation, state }) => [orientation, state])).toEqual([
      ['front', 'on'],
      [undefined, undefined],
      ['side', 'off'],
    ]);
    const exported = await buildAssetsExportZip([uploaded satisfies ExportableAsset]);
    const zip = await JSZip.loadAsync(exported);
    const manifest = JSON.parse((await zip.file('assets/furniture/LAMP/manifest.json')?.async('string')) ?? '') as {
      members: { members: Record<string, unknown>[] }[];
    };
    expect(manifest.members[0]?.members[1]).toMatchObject({ id: 'LAMP_1', orientation: '', state: '' });

    const downloaded = await decodeFurnitureZip(exported, () => false);
    expect(withoutFile(downloaded.manifest)).toEqual(withoutFile(uploaded.manifest));
    expect(downloaded.sprites).toEqual(uploaded.sprites);
  });
});
