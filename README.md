# 交接软管的编号识别与压力试验接续

模拟压力值不是实物参数。probeStamp 引用安装代次，同次保持需要端点同 session 和覆盖完整。connector label 可以重用，hose serial 不复用。 a 在本例中未拆换，mount=1 在 s 仍有效。两个 session 独立。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
