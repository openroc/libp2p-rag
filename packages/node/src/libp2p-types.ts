/**
 * libp2p 运行时类型（从 `node.ts` 拆出）。
 *
 * 为什么单独成文件：这些类型是**适配层**的形状描述，不含任何业务逻辑。
 * 之前它们住在 `node.ts` 里，导致「端口定义」必须依赖「服务端实现文件」——
 * 客户端（`client.ts`）为了拿到 libp2p 的类型，只能 import 服务端模块，
 * 依赖方向被倒置。拆到这里之后，端口层（`ports.ts`）与适配层（`node.ts`）
 * 共享同一份形状定义，谁也不依赖谁。
 *
 * 层次：libp2p-types.ts（形状） ← ports.ts（端口）/ node.ts（适配器）
 */

import type { GossipSub } from '@libp2p/gossipsub';
import type { Identify } from '@libp2p/identify';
import type { KadDHT } from '@libp2p/kad-dht';
import type { Ping } from '@libp2p/ping';
import type { Libp2p } from 'libp2p';

/**
 * 本节点实际装的服务集合。
 * `dht` 是可选的（`useDht=false` 时不装）—— 写成可选键，
 * `createLibp2p` 的 services 映射类型就会自动把它标成可选，无需强转。
 * 注意：这里必须用 `type` 而不是 `interface` —— interface 没有隐式索引签名，
 * 满足不了 `createLibp2p<T extends ServiceMap>` 的约束。
 */
export type RagServiceMap = {
  identify: Identify;
  ping: Ping;
  pubsub: GossipSub;
  dht?: KadDHT;
};

/**
 * libp2p 3.x 把 `components`（含 `privateKey`）移出了公开的 `Libp2p` 接口，
 * 但运行时仍然存在 —— 回执签名必须用节点私钥。
 * 这里显式声明我们真正用到的那一小块，避免在业务代码里到处 `as any`。
 */
export interface Libp2pPrivateKeyAccess {
  components: {
    privateKey: { sign(data: Uint8Array): Promise<Uint8Array> };
  };
}

/** 节点内部持有的 libp2p 实例类型 */
export type RagLibp2p = Libp2p<RagServiceMap> & Libp2pPrivateKeyAccess;
