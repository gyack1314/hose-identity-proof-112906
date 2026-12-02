# 交接软管的编号识别与压力试验接续

模拟压力值不是实物参数。probeStamp 引用安装代次，同次保持需要端点同 session 和覆盖完整。connector label 可以重用，hose serial 不复用。 a 在本例中未拆换，mount=1 在 s 仍有效。两个 session 独立。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
node src/app.mjs inputs/case.json   # 判别一份保持证据
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
`node src/app.mjs <case.json|资料目录>` 输出 JSON 报告；资料目录必须恰好包含一份 `.json`。

## 判别规则

服务把“可继续使用”拆成四件独立的事，任何一件缺失都不能把读数当成完整试验：

- **当前连接关系**：每个端位（end）记录软管序号、安装代次（mount）、传感器归属和所属设备时段（session）。
  自动托管和 `rehang` 会重新核对软管序号；序号与端位分开保存，同一序号可以在不同端位之间移动。
- **接头实际读标**：`readLabel` 只按标签匹配软管。标签可以重复，因此只得到一条候选时才确认序号，
  多条候选判为 `LABEL_AMBIGUOUS`，不会拿标签当序号。
- **传感器与设备时段**：读数必须来自本时段登记的设备与传感器；窗口之外的读数不计入。
- **补包代次**：同一份证据不能混用不同代次的补包（`PACK_MIX`）。

### 状态

| 状态 | 含义 |
| --- | --- |
| `approved` | 所有必需端位都有本时段、本安装代次、覆盖完整的证据 |
| `provisional` | 证据可用，但接管反馈没有给出可核对的软管序号，身份只算临时确认 |
| `partial` | 只有部分端位有据；已签的部分按端位保留，双侧用途等待完成证据或改接另一试验台 |
| `suspended` | 曾经可用，随后发生拆下/中断；授权暂时停用，可重新接另一试验台 |
| `conflicted` | 曾经可用或已授权，随后发现连接冲突；过去动作保留，现有授权降为 `restricted` |
| `rejected` | 没有可用证据 |

`authorize` 只接受 `approved` / `provisional`。授权后再出现连接冲突，工单 `query` 会同时返回
当前限制（`restrictions`）和可替代的试验（`alternatives`），历史动作不会被删除。

### 拆下又挂回

`rehang` 区分三种结果：

- `readSerial` 读到同一序号 → `same-hose`，原安装代次重新连接，旧保持继续有效；
- 读到另一序号 → `replaced`，开新安装代次，旧证据作废；
- 没有读标或标签有歧义 → `unconfirmed` / `label-ambiguous`，不声称同一软管，旧证明不保留。

## 数据格式

```json
{
  "hoses": { "H": { "label": "blue" } },
  "benches": { "A": { "name": "一号台" } },
  "requests": { "transfer": { "ends": ["a", "b"], "duration": 4 } },
  "topology": { "before": { "a": "H", "b": "H" } },
  "messages": [
    { "end": "a", "session": "r", "mount": 1, "span": [1, 5], "steady": true }
  ],
  "events": [["test", "r"], ["claim", "transfer", "r"], ["query", "r"]]
}
```

事件数组可选；也可在代码里直接调用 `DeviceService` 的方法：

- 台架与目录：`addHose`、`addBench`、`requestTest`
- 接入：`attach`、`detach`、`rehang`、`reconnect`、`move`、`readSerial`、`readLabel`、`setSensor`
- 设备时段：`startSession(id, { window, device, bench, packs })`、`installPack`
- 证据与判别：`readPressure`、`claim`、`authorize`、`query`

所有报告都是快照；历史（`history`）与发现（`findings`）只追加，不删除。
