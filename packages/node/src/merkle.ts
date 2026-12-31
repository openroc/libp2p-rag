/**
 * Merkle 根（chunk_id 集合）。
 *
 * 公告里的 root 是**作者自述的弱承诺**（设计 §4.3 规则 4），
 * 但它至少让「命中集合是否属于作者声明的那批内容」可被抽查核对。
 */

import { createHash } from 'node:crypto';

function hashLeaf(id: string): Buffer {
  return createHash('sha256').update(id, 'utf8').digest();
}

export function merkleRoot(chunkIds: Iterable<string>): string {
  const ids = [...chunkIds].sort();
  if (ids.length === 0) {
    return createHash('sha256').update('', 'utf8').digest('hex');
  }
  let level: Buffer[] = ids.map(hashLeaf);
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]!;
      const right = level[i + 1] ?? left; // 奇数个时重复最后一个
      next.push(createHash('sha256').update(left).update(right).digest());
    }
    level = next;
  }
  return level[0]!.toString('hex');
}
