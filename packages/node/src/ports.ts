/**
 * 端口层（Ports）：客户端**需要什么**的契约声明。
 *
 * 本文件只含类型，不含任何实现，也不 import 服务端实现（`node.ts`）。
 * 拆分前，`client.ts` 直接 `import { RagNode } from './node.ts'`，
 * 于是：
 * - 客户端在编译期就绑死了「服务端具体是哪个类」，
 * - 想复用客户端逻辑（比如离线评测、换一个传输实现）就必须拖上整个 libp2p 服务端；
 * - 依赖方向倒置：消费者依赖了被消费的实现。
 *
 * 拆分后：`node.ts`（适配器）实现本文件声明的端口，`client.ts`（编排）只认端口。
 * 这就是「依赖倒置」在本仓库的最小落地形态 —— 不引入任何第三方 DI 容器。
 *
 * 纪律：端口**只声明客户端真正用到的能力**。往里塞用不到的东西
 * （例如把整个 libp2p 节点状态塞进来）就等于没拆。
 */

import type { CID } from 'multiformats/cid';

import type { RagLibp2p } from './libp2p-types.ts';
import type { ResilienceState } from './resilience.ts';

/**
 * 公告路由表中**一个持有者**对客户端可见的信息。
 *
 * 客户端只关心两件事：
 * 1. 它的公告周期（推导「等多久才算等齐持有者」的静默窗口）；
 * 2. 它的副本组标识（决定要不要和别的 peer 做跨副本交叉比对）。
 *
 * 其余公告字段（root / chunk_count / capabilities …）对客户端的
 * 发现与校验流程没有影响，**不**暴露 —— 暴露了端口就会退化成「整个 Advert」。
 */
export interface RoutePeerView {
  /** 该持有者的公告周期（毫秒） */
  readonly announce_interval_ms: number;
  /** 副本组标识；'' = 未声明（不参与集合一致性比对） */
  readonly replica_group: string;
}

/**
 * 域哈希 → 持有者视图（**只读**）。
 *
 * 只读是刻意的：客户端只能「看」路由表，不能改它 ——
 * 路由表由公告平面（服务端）维护。
 */
export interface RouteTableView {
  get(domainH: string): ReadonlyMap<string, RoutePeerView> | undefined;
}

/** 热路径路由缓存项（域哈希 → 最近一次发现到的持有者 + 发现时刻） */
export interface RouteCacheEntry {
  peers: Set<string>;
  announceIntervalMs: number;
  at: number;
}

/**
 * DHT 的最小能力：按 CID 找 provider。
 *
 * 只声明「找 provider」这一件事 —— 返回值刻意放宽为 `unknown`，
 * 因为 libp2p 的 ProviderEvent 里除了 providers 还有别的字段，
 * 客户端只取 `providers[].id`。
 */
export interface DhtLike {
  findProviders(cid: CID): AsyncIterable<unknown>;
}

/**
 * 客户端运行所需的**全部**宿主能力。
 *
 * 这是客户端与「谁在跑」之间唯一的耦合点：客户端不认识 `RagNode`，
 * 只认识这个接口。任何实现了它的宿主都能跑同一套客户端逻辑。
 */
export interface ClientContext {
  /** 本节点 peer id（候选 peer 集合里要排除自己） */
  readonly peerId: string;
  /** 查询方使用的嵌入指纹 */
  readonly localEmbedFp: string;
  /** 客户端默认超时（毫秒） */
  readonly requestTimeoutMs: number;
  /** 公告平面维护的路由表（只读视图） */
  readonly routes: RouteTableView;
  /** 热路径路由缓存 */
  readonly routeCache: Map<string, RouteCacheEntry>;
  /** 韧性状态：每 peer 限流器 / 请求合并器 / 结果缓存 */
  readonly resilience: ResilienceState;
  /** 发现平面的 DHT（未启用时为 null） */
  readonly dht: DhtLike | null;
  /** 传输层实例（拨号 / 取公钥 / 日志） */
  readonly libp2p: RagLibp2p;
  /** 订阅某个域的公告 topic（拿到「谁持有这个域」） */
  subscribeDomain(domain: string): string;
  /** 日志出口 */
  log(msg: string): void;
}
