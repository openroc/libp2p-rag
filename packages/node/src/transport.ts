/**
 * 传输层（Transport）：把一次请求送出去、把一条消息读回来。
 *
 * 这一层只关心「字节怎么进出」，不关心「发现了谁」「结果怎么合并」「什么算可疑」。
 * 拆出来的目的：`client.ts` 里原来混着拨号、读流、编解码与编排，
 * 任何一处改动都会牵连整条链路；现在传输原语可以单独被测、单独被替换。
 *
 * 本模块**不依赖**服务端实现（`node.ts`），只依赖端口（`ports.ts`）。
 */

import { peerIdFromString } from '@libp2p/peer-id';
import type { PeerId } from '@libp2p/interface';
import type { Stream } from '@libp2p/interface';

import type { PeerOutcome } from './client-types.ts';
import type { ClientMetrics } from './metrics.ts';
import type { ClientContext } from './ports.ts';
import { PROTOCOL_ID, decodeMessage, encodeMessage } from './protocol.ts';
import type { SearchRequest, SearchResponse } from './protocol.ts';

/**
 * 从流里读一条消息（libp2p 的 message 事件 = 一条完整消息）。
 *
 * 语义：
 * - 超时 ⇒ 抛错（调用方记为 timeout ⇒ 可重试）；
 * - 对端在收到消息前关流 ⇒ 抛错（通信失败 ⇒ 可重试）。
 *
 * 两者都**显式失败**，绝不返回空消息。
 */
export function readMessage(stream: Stream, timeoutMs = 10_000): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('读取消息超时'));
    }, timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      stream.removeEventListener('message', onMessage as never);
      stream.removeEventListener('close', onClose as never);
    };
    const onMessage = (ev: { data: unknown }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const data = ev.data as Uint8Array | { subarray(): Uint8Array };
      const bytes =
        data instanceof Uint8Array ? data : new Uint8Array((data as { subarray(): Uint8Array }).subarray());
      resolve(bytes);
    };
    const onClose = (ev: { error?: Error }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `流在收到消息前关闭${ev?.error ? `：${ev.error.message}` : ''}`,
        ),
      );
    };

    stream.addEventListener('message', onMessage as never);
    stream.addEventListener('close', onClose as never);
    stream.resume();
  });
}

/**
 * 向单个 peer 发**一次**查询（不重试、不限流 —— 那两件事在 `client.ts` 的韧性层）。
 *
 * 返回值：
 * - `response`：成功解码的应答（`ok:false` 的显式拒答也会给出，由调用方判状态）；
 * - `outcome`：该 peer 的结局记录（status / detail / 命中数）。
 *
 * 口径纪律：拨号失败、超时、通信错误都**显式落到 outcome.status**，
 * 不允许「静默没有结果」。
 */
export async function dialSearch(
  ctx: ClientContext,
  peerId: string,
  req: SearchRequest,
  timeoutMs: number,
  metrics?: ClientMetrics,
): Promise<{ response?: SearchResponse; outcome: PeerOutcome }> {
  const outcome: PeerOutcome = {
    peer: peerId,
    status: 'error',
    hits: 0,
    dropped_tampered: 0,
  };
  const started = Date.now();
  let stream;
  let target: PeerId;
  try {
    target = peerIdFromString(peerId);
    stream = await ctx.libp2p.dialProtocol(target, PROTOCOL_ID);
  } catch (err) {
    outcome.detail = `拨号失败：${(err as Error).message}`;
    metrics?.peer_latencies_ms.push(Date.now() - started);
    return { outcome };
  }

  const timer = setTimeout(() => {
    outcome.status = 'timeout';
    outcome.detail = `超时（${timeoutMs}ms）`;
    stream.abort(new Error('timeout'));
  }, timeoutMs);

  try {
    const payload = encodeMessage(req);
    if (metrics) metrics.bytes_up += payload.byteLength;
    await stream.send(payload);
    const raw = await readMessage(stream, timeoutMs);
    if (metrics) metrics.bytes_down += raw.byteLength;
    const res = decodeMessage<SearchResponse>(raw);
    clearTimeout(timer);
    if (!res.ok) {
      outcome.status = 'rejected';
      outcome.detail = `${res.error.code}: ${res.error.message}`;
      return { outcome };
    }
    outcome.status = 'ok';
    outcome.hits = res.hits.length;
    return { response: res, outcome };
  } catch (err) {
    clearTimeout(timer);
    if (outcome.status !== 'timeout') {
      outcome.status = 'error';
      outcome.detail = (err as Error).message;
    }
    return { outcome };
  } finally {
    metrics?.peer_latencies_ms.push(Date.now() - started);
    await stream.close().catch(() => {});
  }
}
