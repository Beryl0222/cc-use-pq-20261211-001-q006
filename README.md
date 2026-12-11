# 跨馆借展装箱交接核验台

用离线文件核对出借馆的装箱册、接收馆的独立回执及库房安排。所有示例均为虚构。分钟、克及字节位置采用整数。时间窗和证据范围采用左闭右开。

## 使用

体检命令为 `npm test`，构建为 `npm run build`，完整演示为 `npm run acceptance`，换箱全流程演示为 `npm run acceptance:swap`。构建后 `npm run loan-vault -- preview` 可读取以下文件参数。

| 选项 | 输入 |
| --- | --- |
| `--catalog` | 目录版、借展册、部件、运输箱与库房窗口 |
| `--inventory` | 每个收件渠道的编号及相对文件名 |
| `--receipts` | 接收馆对确切封册、箱号和封条的检查 |
| `--plan` | 每册候选入库时段及库房关闭范围 |
| `--at` | 截止分钟 |
| `--width` | 每次读取的字节数，缺省 8192，范围 1 到 65536 |

`issue` 在同样参数上加 `--report`，生成一次性报告。 `verify` 从报告取截止分钟，使用同一组输入重算。 `trace` 以 `--report --inventory --book --object` 取回档案记载的原字节区间及 Base64。 `read` 检视报告。 `compare` 用 `--before --after` 对照两份已出具报告。

`unloading` 使用 `--report --receipts --at` 核对实际卸货。签出用 `issue-unloading` 加 `--out`，复核用 `verify-unloading`。 `ledger` 用 `--report --ledger` 对照签发与现场排班。 `condition` 用 `--report --diary --at` 核对装载前与入库现场的记录，两者也能用对应 `issue-*` 命令签出文件。

## 换箱（转运点备用箱）

原箱载重与容差合格并不代表它在转运点仍可承运全部部件。转运点现场检查可把原箱限定为某一类部件（目录部件策略上的可选 `kind`，或检查文书中的 `allowedKinds`/`allowedObjects`）；出借方改用空闲备用箱时，**箱号身份、型号、逐项放行与独立封存缺一不可**：同型号只是 `model` 相同，不同箱号是不同物理箱，旧授权的时间窗、状态或被取代关系必须被区分。

换箱核验以已签发的交接报告（`issue` 的信封）为不可变锚点，另出一份绑定其 checksum 的换箱审批信封，不回写、不连带改动同册未换箱的件。命令：

| 命令 | 输入与动作 |
| --- | --- |
| `swap` | `--report` 交接报告、`--catalog` 目录、`--request` 换箱申请、`--transfer` 转运点检查、`--releases` 备用箱放行授权、`--sealing` 独立封存证明，可选 `--plan` 计算备用箱库位，`--at` 决定分钟；输出换箱审计 |
| `issue-swap` | 同 `swap`，再加 `--out`，一次性写出 `{ checksum, audit }` 审批信封 |
| `verify-swap` | 同一组证据加 `--out`，按审批内截止分钟重算并核对 checksum |
| `swap-trace` | `--swap` 审批信封、`--report` 交接报告、`--inventory` 来源清单、`--object` 部件；取回批准所引用装箱帧的原字节区间与 Base64 |

也可用 `--dossier <file>` 提供 `loan-swap-dossier/1` 束文件，其内联 `request`、`transfer`、`releases`、`sealing` 与可选 `plan` 四份原始文书。命令别名 `crate-swap`、`issue-crate-swap`、`verify-crate-swap`、`swap-evidence` 指向同一实现；编程入口为 `src/custody/swap.ts`（`swapAudit`/`issueSwap`/`verifySwap`/`swapTrace`/`evaluateSwap`），并在 `src/custody/crate-swap.ts`、`src/custody/substitution.ts`、`src/dispatch/swap.ts`、`src/dispatch/crate-swap.ts` 提供同名再导出。

文书格式与判定：

- 换箱申请 `loan-swap-request/1`：`{ format, id, handoff, book, targetCrate, objects?, minute }`；`objects` 是出借方提议清单，可省略（由工作台按检查结论推导必需换箱集），也可含 `target: { crate }` 与可选 `sourceCrate`。
- 转运检查 `loan-transfer-inspection/1`：`{ format, inspections: [{ id, book, crate, point, minute, allowedKinds?: string[], allowedObjects?: string[], note? }] }`；`restriction: { kinds|allowedKinds|onlyKinds, objects|allowedObjects }` 形状同样接受。时间窗与所有证据可见性均按整数分钟、左闭右开，`minute <= --at` 才可见。
- 放行授权 `loan-crate-releases/1`：`{ format, releases: [{ id, crate, model?, owner?, kinds?: string[], objects?: string[], seal?, from, to, minute, state: active|revoked|superseded, supersedes?, note? }] }`。授权必须精确匹配申请的 `targetCrate`（同型号的另一箱只进入 `identity.sameModelCrates` 与 `distinguished`），在 `[from,to)` 内、`state=active`、出借方一致、型号一致，且按部件 `kind` 或对象 `id` 覆盖；同一 id 重复内容不一致按冲突处理。过期、撤销、被取代、未生效、跨箱、跨型号、范围不符均记录原因并阻止批准。
- 封存证明 `loan-sealing-certificates/1`：`{ format, certificates: [{ id, book, crate, seal, authority?, minute, proof, objects, state: confirmed|held, note? }] }`。`proof` 必须等于交接报告记载的确切内容摘要，箱号必须是备用箱；同一备用箱对同一批件出现互斥封条或 `held` 结论时为冲突。新证明分钟晚于原检查时，截止时刻看不到完整封存，审计状态为 `sealing_pending` 且不计算库位；补齐后为 `approved`，并把实际采用的封条、证明 id、授权 id 逐件写入 `pieces` 与 `move`。
- 工作台按**实际部件**裁决：原装箱帧中实际位于被检原箱、且不属于 `allowedKinds/allowedObjects` 的件才是必需换箱件；申请中夹带的、原检查本就允许的同类件判为 `not_moved` 并留在原箱，同册其他件的状态与原报告排班（`originalLocation`，来自已签发报告）原样保留。必需件漏报、原交接件非 `accepted`、备用箱容量不足（按真正移入件的实测质量合计）等一律 `blocked` 并列入 `blockers`。
- 库位 `location` 只在封存完成后计算：质量取 `move.mass`（真正由备用箱承运的件），复用计划的同一套 bay 归属、库房可用窗、最大质量、预约时长、`from >= max(--at, 册到达分钟)` 与关闭范围规则，逐选项给出 `attempts` 与 `chosen`；未提供 `--plan` 时为 `not_evaluated`。
- 审批信封绑定交接 checksum 与目录、申请、检查、授权、封存（及可选计划）各输入的规范哈希；接收馆可用 `verify-swap` 重放，并用 `swap-trace` 对照批准时采用的封条与装箱原件字节。所有示例均为虚构。

## 来件

一个帧使用十进制 **UTF-8 字节数**、冒号、对应长度的 JSON 和一个换行字节。每册以 `open` 开始，按 ordinal 依次收 `piece`，在 `close` 核对条目数和内容摘要。内容摘要是各条 JSON 原始载荷的 SHA-256 小写十六进制，用换行号连接后再算 SHA-256。证据中的起止覆盖帧，含长度头和末尾换行。

目录按册保存出借方、接收方、入库时段、预期箱件和质量容差。库房只接收归属正确、实际装载符合预约时长和重量的册。独立回执按册、封条、确切内容摘要与接收馆查找，同一分钟出现互斥结论会留待复核。后续出现的相邻独立件仍各自办理。已出具报告同时绑定目录、回执、计划、来源及确切观察结果。验证要求配套原件和报告对应，允许用不同的块大小读取原件。

合成输入及完整字段例见 `tests/fixtures.ts`、`tests/field.test.ts`。原始档案均在独立目录准备，在正式输出处拒绝覆盖同名文件。
