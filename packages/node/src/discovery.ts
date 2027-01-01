/**
 * 客户端发现层（Discovery）：「谁持有这个域」。
 *
 * 两个平面合起来才算完整：
 * - **公告平面**（gossipsub）：持有者按自己的周期重发公告；
 * - **DHT 平面**（LAN Kademlia）：持有者把「域哈希 → 我」登记成 provider 记录。
 *
 * 两个平面都**不完整**（公告可能滞后/丢失，provider 记录会过期），
 * 所以取并集，并显式报出「只有某一个平面发现到的持有者」。
 *
 * 拆出来的目的：`client.ts` 原来同时管「怎么找到人」和「找到人之后怎么问、怎么合并」，
 * 现在发现层可以单独被理解与替换（例如将来换一套发现机制，不必动合并逻辑）。
 *
 * 本模块只依赖端口（`ports.ts`），不依赖服务端实现。
 */

import { domainCid } from './dht.ts';
import type { ClientContext } from './ports.ts';

export interface RouteWaitResult {
  /** 观察到的最大公告周期（毫秒）；0 = 一个公告都没收到 */
  announceIntervalMs: number;
  /** 实际使用的等待窗口（毫秒） */
  windowMs: number;
  /** 是否在预算内等到了静默窗口 */
  settled: boolean;
  /** 实际等待时长（毫秒） */
  waitedMs: number;
}

/**
 * 等待某个域的公告到达（拿到 peer 路由）。
 *
 * 注意：不能「一收到第一个公告就返回」——不同持有者的公告到达时刻不同
 * （各节点按自己的 announce 周期重发），过早返回会导致只问到一个 peer，
 * 去重/多副本场景就会漏掉其他持有者。
 *
 * 因此这里用**稳定窗口**：首次发现路由后，继续等一个静默期，
 * 期间若又出现新持有者就重新计时。静默期长度不是拍脑袋定的，而是
 * `max(settleMs, 已观察到的最大公告周期)` —— 保证覆盖一个完整公告周期，
 * 这样「在我们订阅之后才发出公告」的持有者也能被等到。
 */
export async function waitForRoutes(
  ctx: ClientContext,
  domainH: string,
  opts: { settleMs: number; budgetMs: number },
): Promise<RouteWaitResult> {
  const started = Date.now();
  const deadline = started + opts.budgetMs;
  let seen = 0;
  let lastChange = started;
  let announceIntervalMs = 0;

  for (;;) {
    const peers = ctx.routes.get(domainH);
    const size = peers?.size ?? 0;
    if (size > seen) {
      // 出现了新持有者 → 重新计时
      seen = size;
      lastChange = Date.now();
    }
    for (const advert of peers?.values() ?? []) {
      if (advert.announce_interval_ms > announceIntervalMs) {
        announceIntervalMs = advert.announce_interval_ms;
      }
    }
    const windowMs = Math.max(opts.settleMs, announceIntervalMs);
    const now = Date.now();
    if (seen > 0 && now - lastChange >= windowMs) {
      return {
        announceIntervalMs,
        windowMs,
        settled: true,
        waitedMs: now - started,
      };
    }
    if (now >= deadline) {
      // 预算耗尽：可能还有持有者没公告出来 → 交给上层显式告警，不静默当「找齐了」
      return {
        announceIntervalMs,
        windowMs,
        settled: false,
        waitedMs: now - started,
      };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** 通过 DHT provider 记录找出持有该域的 peer */
export async function dhtProviders(
  ctx: ClientContext,
  domainH: string,
): Promise<string[]> {
  if (!ctx.dht) return [];
  const cid = await domainCid(domainH);
  const found = new Set<string>();
  try {
    for await (const event of ctx.dht.findProviders(cid)) {
      const providers = (event as { providers?: { id?: unknown }[] }).providers;
      for (const p of providers ?? []) {
        const id = p.id as { toString(): string } | undefined;
        if (id) found.add(id.toString());
      }
    }
  } catch (err) {
    // libp2p 3.x 的 logger 是 ComponentLogger：没有 .error，必须先 forComponent
    ctx.libp2p.logger.forComponent('p2p-rag/client').error(`[dht] findProviders 失败：${(err as Error).message}`);
  }
  return [...found];
}

/**
 * 后台刷新某个域的路由缓存（过期时触发，不阻塞正在进行的查询）。
 *
 * 失败只记日志：后台刷新失败不影响本次查询的正确性，
 * 下次查询会再用旧路由试一次 —— 缓存是**优化**，不是**正确性依赖**。
 */
export async function refreshRouteCache(
  ctx: ClientContext,
  domain: string,
  domainH: string,
  settleMs: number,
  topicWaitMs: number,
  useDht: boolean,
): Promise<void> {
  try {
    const [dht, waited] = await Promise.all([
      useDht ? dhtProviders(ctx, domainH) : Promise.resolve([] as string[]),
      waitForRoutes(ctx, domainH, { settleMs, budgetMs: topicWaitMs }),
    ]);
    const peers = new Set<string>();
    for (const p of ctx.routes.get(domainH)?.keys() ?? []) peers.add(p);
    for (const p of dht) peers.add(p);
    peers.delete(ctx.peerId);
    if (peers.size > 0) {
      ctx.routeCache.set(domainH, {
        peers,
        announceIntervalMs: waited.announceIntervalMs,
        at: Date.now(),
      });
    }
  } catch (err) {
    ctx.log(`[client] 后台刷新域 ${domain} 的路由缓存失败：${(err as Error).message}`);
  }
}
