# 第三方文件声明（NOTICE）

本仓库整体以 **MIT** 许可发布（见根目录 `LICENSE`）。

但 `libp2p-notes/` 目录下的文件是**上游项目的拷贝**，不适用本仓库的 MIT 许可，
而是各自保留上游的许可（libp2p 生态普遍为 **MIT OR Apache-2.0** 双许可）。
这些文件仅作为**协议与实现参考**，本仓库自身代码**不引用**它们
（全仓无任何 import / 引用）。

| 文件 | 上游来源 | 上游许可 |
|---|---|---|
| `libp2p-notes/gossipsub-v1.1.md` | [libp2p/specs — pubsub/gossipsub/gossipsub-v1.1.md](https://github.com/libp2p/specs/blob/master/pubsub/gossipsub/gossipsub-v1.1.md) | MIT OR Apache-2.0 |
| `libp2p-notes/gossipsub-index.ts` | [libp2p/js-libp2p — packages/pubsub/gossipsub/src/index.ts](https://github.com/libp2p/js-libp2p/tree/master/packages/pubsub/gossipsub) | MIT OR Apache-2.0 |
| `libp2p-notes/kad-dht-README.md` | [libp2p/js-libp2p — packages/kad-dht/README.md](https://github.com/libp2p/js-libp2p/tree/master/packages/kad-dht) | MIT OR Apache-2.0 |

上游许可全文：

- MIT：<https://opensource.org/licenses/MIT>
- Apache-2.0：<http://www.apache.org/licenses/LICENSE-2.0>

若上游某文件自身带有许可/版权头，以该文件的头部声明为准
（例如 `kad-dht-README.md` 末尾的 `# License` 段）。

---

其余第三方依赖（运行时，不随本仓库分发，由 `package.json` / `package-lock.json` 声明）：

| 依赖 | 许可 | 用途 |
|---|---|---|
| `libp2p` | MIT OR Apache-2.0 | P2P 组网（gossipsub / kad-dht / TCP）|
| `@huggingface/transformers` | Apache-2.0 | 本地 ONNX 嵌入推理（`BAAI/bge-small-zh-v1.5`）|
| `typescript` | Apache-2.0 | 仅开发期，类型检查 |

模型权重 `BAAI/bge-small-zh-v1.5` **不入库**（`models/` 在 `.gitignore` 中），
需自行获取 —— 仓库根目录执行 `node tools/fetch-model.ts`（唯一入口）。
该脚本从 [Xenova/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5)（transformers.js 官方转换版，
含 fp32 `onnx/model.onnx`）取文件，模型权重本身遵循上游模型仓的许可条款（Apache-2.0）。
