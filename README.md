# QuantForge 量化研究工作台

在浏览器中打开 [index.html](index.html) 即可运行。支持当前版本的 Chrome、Edge、Safari 或 Firefox，网页和 CSV 文件可在本地打开，币安行情需要网络。项目由 HTML、CSS 和 JavaScript 组成。

## 开始回测

1. 网页打开后会跑一次合成数据示例。默认策略为 20／60 日双均线。
2. 可导入单标的 UTF-8 日线 CSV。日期使用 `YYYY-MM-DD`，行情价格使用同一计价与复权口径。每个文件最多 8 MB、30,000 条行情，日期重复或价格无效会在导入时提示。
3. 选择回测区间、策略、周期和成交参数，再运行回测。可切换净值和回撤，悬停或用方向键查看各日数值。
4. 用「下载报告」保存 JSON，其中包含策略参数、行情摘要、指标、每日净值及两套成交记录。「下载 CSV」保存策略成交，含信号日、成交日、成交价格、数量、费用和可用现金。

```csv
date,open,high,low,close
2025-01-02,100,103,99,102
2025-01-03,103,107,102,106
2025-01-06,106,108,104,105
```

以上三行可用于验证买入持有。均线和突破策略需要更多行情用于指标预热。CSV 列顺序可调整，也可包含额外列。

## 获取币安现货日线

展开「币安现货日线」，填入交易对（例如 `BTCUSDT`）和 UTC 日期，再点击「获取行情并回测」。默认选最近 365 根已收盘日线，单次可获取约五年。页面使用币安公开的 `exchangeInfo` 和 `klines`，无需 API Key。请求直接由浏览器发出。

回测会尝试额外获取起始日前 500 根日线用于指标预热。币安数据默认采用每年 365 个交易日，并用交易对的现货 `LOT_SIZE.stepSize` 设置数量步长。行情和初始资金使用交易对的报价币种。例如 `BTCUSDT` 的资金按 USDT 计价。模拟成交使用界面设定的费用和滑点，交易所最小下单金额等交易规则属于后续阶段。

[币安公开行情接口](https://developers.binance.com/docs/binance-spot-api-docs/faqs/market_data_only) · [K 线接口](https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints#klinecandlestick-data)

## 回测口径

| 项目 | 实现 |
| --- | --- |
| 市场范围 | 单标的日线、现货多头和空仓。区间前行情参与计算指标，区间首日才开始生成策略信号。 |
| 策略 | 快线高于慢线时进场，快线低于或等于慢线时退出。突破使用此前 N 日最高价和 M 日最低价，严格突破时触发。买入持有在区间首日开盘建仓。 |
| 成交 | 均线和突破信号于下一条行情的开盘尝试成交。买入加滑点，卖出减滑点，再按成交金额计费。每个基点为 0.01%。 |
| 资金 | 入场时按现金和目标仓位分配买入预算，手续费计入预算，成交数量向下取整为数量步长的整数倍。买入持有只在首日尝试建仓。 |
| 基准 | 与策略采用相同初始资金、滑点、手续费、目标仓位和整手约束，在首日开盘买入持有。 |
| 估值 | 每日收盘时按现金加持仓市值计算权益。期末剩余仓位按收盘价计入权益。 |
| 指标 | 年化复合收益为 `(期末权益 / 初始资金)^(每年交易日 / 区间行情数) - 1`。夏普使用相对前一期权益的日收益样本标准差，零波动时显示空值。回撤峰值从初始资金和历日收盘权益中取高点。 |

本版成交模型为固定滑点、固定比例费用和数量步长约束。数据源以及复权质量由导入的文件决定。多标的组合、企业行动现金流、交易制度细则、部分成交、其他行情源和交易 API 属于后续阶段。

## 代码与选型

- [index.html](index.html) 和 [styles.css](styles.css) 提供工作台界面。
- [app.js](app.js) 负责导入、图表和报告。[binance.js](binance.js) 负责币安公开行情。
- [engine.js](engine.js) 提供 `parseCsv(source)`、`demoBars()` 和 `run(bars, config)`，可独立用 Node.js 加载。
- [开源项目与技能地图](OPEN_SOURCE.md) 包含工具选型、分市场的技术组合和平台扩展阶段。

## 发布和更新网站

使用 `sh scripts/build-site.sh` 生成 `dist/`。站点在浏览器中运行，访客导入的 CSV 在本机浏览器处理。

本地仓库的 origin 指向 GitHub 上的 `zhangjiale327/jiale-quantforge`。首次推送时，在本项目目录执行以下命令。

```sh
git push -u origin master
```

更新时提交改动并推送到 `master`。启用下面任一发布方式后，托管服务会自动部署新的提交。

### 公开源码仓库与公开网站

把项目推到自己的 GitHub 仓库，默认分支使用 `master`。在 **Settings → Pages → Build and deployment** 将 Source 选为 **GitHub Actions**。在 **Settings → Secrets and variables → Actions → Variables** 新增仓库变量 `PUBLISH_GITHUB_PAGES`，值为 `true`。在 **Actions → Deploy QuantForge to GitHub Pages** 运行一次部署。之后每次推送到 `master` 都会自动更新，站点地址可在 **Settings → Pages** 查看。

[GitHub Pages 发布来源说明](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

### 私有源码仓库与公开网站

在 **Cloudflare Pages** 中连接自己的私有 GitHub 仓库。生产分支填写 `master`，构建命令填写 `sh scripts/build-site.sh`，输出目录填写 `dist`。首次部署后会得到一个公开的 `pages.dev` 地址。以后推送到 `master` 会自动更新生产站点。访客通过浏览器访问站点，源仓库按 GitHub 的私有权限管理。当前回测逻辑作为浏览器 JavaScript 随网站交付。

[Cloudflare Pages Git 集成说明](https://developers.cloudflare.com/pages/configuration/git-integration/)
