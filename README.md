# 四海股票模拟盘

用虚拟资金练习看盘、下单和管理持仓。你可以进入系统生成的虚拟市场，也可以跟随沪深、港股、美股和英股的真实行情做模拟交易。两个模拟盘分别记录资金、持仓、委托和成交。

**支持 Web 和 Android。所有委托均为模拟，不连接券商，也不涉及真实资金。**

[打开网页版](https://gupiaomoniqi.org) · [下载 Android APK](https://github.com/mengxingGG/gupiaomoniqi/releases) · [查看更新记录](docs/releases/release-notes.md)

## 界面预览

| Android · 1 分钟 K | Android · 真实行情年 K |
| :---: | :---: |
| <img src="docs/screenshots/android-minute-fixture.png" alt="Android 1 分钟 K 测试画面：价格蜡烛、选中十字线、成交量和交易所本地时间轴" width="320"> | <img src="docs/screenshots/android-year-dell.png" alt="Android 戴尔真实行情年 K：可用年份、成交量和本年未结束提示" width="320"> |
| 测试数据，用于展示分钟蜡烛、成交量和时间读数。 | 模拟器捕获的真实行情示例；截图报价不代表当前价格。 |

**Web · 分时与年 K**（离线测试数据）

<img src="docs/screenshots/web-minute-fixture.png" alt="Web 分时：1 分钟蜡烛、涨跌幅刻度、时间轴和成交量" width="760">

<details>
<summary>查看 Web 年 K：只有四根记录时的显示</summary>

<img src="docs/screenshots/web-year-fixture.png" alt="Web 年 K：四根蜡烛靠左、成交量对齐，并标明历史覆盖范围" width="760">

</details>

## 两种模式

|  | 虚拟市场 | 真实行情模拟盘 |
| --- | --- | --- |
| **行情来源** | 由模拟引擎生成。内置四个市场各 300 只股票，共 1,200 只。 | 使用外部供应商的实际报价与历史数据；供应商覆盖范围按市场和数据类型而异。 |
| **练习内容** | 不依赖即时外部行情练习下单，并观察公司价值、行业周期、事件和模拟交易者怎样影响价格。 | 用外部行情价格练习看盘、模拟委托、撤单和跟踪持仓。 |

支持市价单、限价单和撤单，可按手数、股数或资金比例下单，按市场规则模拟 T+0 / T+1。你可以把股票加入自选，在个股页查看分时、日 K、月 K、年 K 和盘口。Android 端还提供 AI 助手；助手提出的模拟交易须逐笔由你确认。

## 最新更新

### 2026-12-06

- Web 和 Android 分时统一为 1 分钟蜡烛，时间按交易所显示。月 K、年 K 记录少时从左按固定间距排，右侧留白；点选、价格和成交量读数对齐。
- 真实行情按标的、周期补缺。东财已有的有效周期优先，腾讯前复权月线补齐可验证的 A 股月／年 K；数据不足不补造，当年未结束会标注。
- 行情页区分来源时间、接收时间和未知时间；成功但不完整的分页不会误隐藏标的。Android 搜索框保留输入顺序和光标。
- 实盘模拟的个股资料可查看已核实的沪深 A 股总市值和流通市值，保留人民币金额、来源和时间。缺失不显示为零，未验证市场暂不显示。

完整记录：[发布更新](docs/releases/release-notes.md)。

## 快速开始

### Web 和 Android

直接访问 [网页版](https://gupiaomoniqi.org)，或从 [GitHub Releases](https://github.com/mengxingGG/gupiaomoniqi/releases) 下载 Android APK。正式 APK 使用项目的服务地址，无需手填；App 设置页可检查更新。覆盖安装需要使用与旧版本一致的签名。

### 本地运行

需要 **Node.js 22 或更高版本**。Windows 可在仓库根目录运行 `start.bat`，初始化本地数据库并启动 Web 和 API。Cloudflare 域名隧道单独由 `start-domain.bat` 管理，本地开发不用启动隧道。

也可在仓库根目录执行：

```bash
npm ci
npm run local:prepare
npm run dev
```

- Web：<http://localhost:5173>
- API：<http://localhost:3100>
- 服务与行情状态：<http://localhost:3100/api/health>

首次初始化会准备虚拟市场股票池。已有可用数据库时不会覆盖股票池。

## 配置与部署

按需将 [`config.example.json`](config.example.json) 复制为 `config.json`。SMTP 和可选的 OpenAI 兼容 LLM 交易者默认关闭。不要提交实际配置、API Key 或 SMTP 授权码；公网模型地址应使用 HTTPS。

配置按显式启动参数、`APP_CONFIG_PATH`、工作目录 `config.json` 的优先顺序查找。部署时将持久配置、行情数据库和助手数据放在发行目录之外，备份后再升级。发布 APK 不会自动更新服务端；请先在测试环境确认两端的兼容性。

- SMTP 用于注册验证码和密码重置，配置变更需要受控重启。
- 可选 LLM 交易者用于虚拟市场模拟，`jsonSchemaMode` 默认 `object`，确定提供方支持严格 JSON Schema 后才设为 `strict`。

## 真实行情缺失或延迟怎么办

`/api/health` 返回 HTTP 200 只说明应用能响应。行情同步状态在响应的 `realMarket` 中。若它显示 `DEGRADED`，比较分市场扫描结果、失败页和最后成功时间，不要把保留的旧报价当成本轮成功更新。

系统会保留最近成功的行情。在支持的市场和数据类型上，主源缺失时可以按单股尝试其他供应商；不同供应商的市场、分时、历史 K 线及盘口覆盖并不相同。**有最新报价不代表历史 K 线完整，补缺也不代表失败的全市场分页已恢复。** 真实行情不会用虚拟价格补洞。以界面展示的数据来源和行情时间为准。

更多细节：[个股市值口径](docs/market-cap.md) · [行情数据多路线评估](docs/行情数据多路线评估.md) · [真实行情运维指南](docs/东方财富真实行情接口与运维指南.md)。

## 开发与验证

| 目录 | 职责 |
| --- | --- |
| `server/` | 行情同步、模拟市场、撮合、账户和 API |
| `web/` | Web 前端 |
| `android/` | Kotlin / Jetpack Compose 客户端 |
| `shared/` | Web 与服务端共用的类型和接口约定 |

```bash
npm test
npm run test:web
npm run build
```

Android 需要 JDK 17 和 Android SDK Platform 35。Windows 在仓库根目录执行：

```powershell
.\android\gradlew.bat -p android :app:testDebugUnitTest :app:assembleDebug
```

Linux / macOS 对应命令：

```bash
sh android/gradlew -p android :app:testDebugUnitTest :app:assembleDebug
```

进一步阅读：[规则 AI 2.0 与市场状态引擎](docs/规则AI2.0与市场状态引擎.md) · [运行性能与账户恢复](docs/运行性能与账户恢复.md) · [Android 助手接口与搜索](docs/1.1.1-接口与搜索.md)。

## 发布校验

发布新 APK 之前，用上一版已发布的 APK 校验软件包名称、内嵌版本及签名，并确认 Android 内部版本号递增。校验工具需要 JDK 和 Android SDK Build Tools（默认 35.0.0）。

```bash
node scripts/verify-android-release.mjs --apk ./gupiaomoniqi-1.2.0.apk --reference ./gupiaomoniqi-1.1.2.apk --version-name 1.2.0 --version-code 11
```

GitHub 发版只更新源码和公开下载。现有服务端、Web 站点与 App 内更新目录需要独立部署；升级现有库前先备份，再用测试实例验证行情接口和增量数据库升级。

本项目用于学习、测试和模拟交易，不构成投资建议。[许可证](LICENSE)
