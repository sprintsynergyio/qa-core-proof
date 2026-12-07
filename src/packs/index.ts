import type { Pack } from '../types.js';
import { carePack } from './care.js';
import { finPack } from './fin.js';
import { insPack } from './ins.js';
import { shopPack } from './shop.js';

export const BUILTIN_PACKS: Pack[] = [finPack, shopPack, carePack, insPack];

export function resolvePacks(ids: string[], extra: Pack[] = []): Pack[] {
  const all = [...BUILTIN_PACKS, ...extra];
  return ids.map((id) => {
    const p = all.find((x) => x.id === id);
    if (!p) throw new Error(`Unknown pack "${id}". Known: ${all.map((x) => x.id).join(', ')}`);
    return p;
  });
}
