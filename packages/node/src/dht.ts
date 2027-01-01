/**
 * 发现平面（Discovery）：DHT provider 记录。
 *
 * 与 `discovery.ts`（客户端发现层）配套：本文件只管「域哈希 ↔ DHT provider 记录的 CID 映射」，
 * 是 DHT 这一侧的唯一入口。
 *
 * 为什么单独成文件：CID 的构造依赖 multiformats（sha256 + raw codec），
 * 而它同时被服务端（登记 provider 记录）与客户端（查 provider 记录）使用。
 * 放在 `node.ts` 里时，客户端为了算一个 CID 必须 import 整个服务端模块。
 */

import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';

const encoder = new TextEncoder();

/** 域哈希 → DHT provider 记录用的 CID */
export async function domainCid(domainH: string): Promise<CID> {
  const digest = await sha256.digest(encoder.encode(domainH));
  return CID.create(1, raw.code, digest);
}
