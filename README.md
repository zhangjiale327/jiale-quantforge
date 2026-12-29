# QuantForge 量化研究工作台

在浏览器中打开 [index.html](index.html) 即可运行。支持当前版本的 Chrome、Edge、Safari 或 Firefox，网页和 CSV 文件可在本地打开，币安行情需要网络。项目由 HTML、CSS 和 JavaScript 组成。

## 开始回测

1. 页面默认展示 USDT 本位永续合约的合成示例，采用 20／60 日双均线、1 倍杠杆和多空切换。输入 `BTCUSDT` 等合约代码并点击「获取行情并回测」即可切换到币安历史数据。
2. 「导入现货 CSV」可切换到现货模式并读取单标的 UTF-8 日线 CSV。日期使用 `YYYY-MM-DD`，行情价格使用同一计价与复权口径。每个文件最多 8 MB、30,000 条行情，日期重复或价格无效会在导入时提示。
3. 选择回测区间、策略、周期和成交参数，再运行回测。可切换净值和回撤，悬停或用方向键查看各日数值。
4. 用「下载报告」保存 JSON，其中包含策略参数、行情摘要、指标、每日净值及两套成交记录。「下载 CSV」保存策略成交，含信号日、成交日、成交价格、数量、费用和账户余额。合约 CSV 另含开平仓动作与已实现盈亏，JSON 报告包含持仓期间的资金费明细。

```csv
date,open,high,low,close
2025-01-02,100,103,99,102
2025-01-03,103,107,102,106
2025-01-06,106,108,104,105
```

以上三行可用于验证买入持有。均线和突破策略需要更多行情用于指标预热。CSV 列顺序可调整，也可包含额外列。

## 币安公开行情

选择「币安 USDT 本位永续合约」或「币安现货」，填写交易对和 UTC 日期，点击「获取行情并回测」。默认取最近 365 根已收盘的日线，单次最多约五年，向前额外取最多 500 根日线预热指标。页面在浏览器里直接读取公开行情，无需 API Key。

合约使用币安 `fapi/v1` 的交易规则、合约成交价 K 线、标记价格 K 线和历史资金费率。合约的数量步长、最小数量、最小名义金额来自当前交易规则。历史规则可能有变化。早期缺少结算标记价的资金费记录使用对应整点的标记价格小时线开盘价估算，报告中的这些记录带有 `estimated: true`。合成示例使用模拟价格，每 8 小时按 0.01% 结算一次，仅用于演示。

[币安合约行情](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Kline-Candlestick-Data) · [标记价格](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Mark-Price-Kline-Candlestick-Data) · [历史资金费率](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Get-Funding-Rate-History) · [现货公开行情](https://developers.binance.com/docs/binance-spot-api-docs/faqs/market_data_only)

## 策略中心和策略工厂

在「策略回测」选取币安现货或永续合约日线、CSV 或合成行情，调整区间、初始资金和交易成本。打开「策略中心」，可比较各策略的累计收益、最大回撤、夏普比率和成交笔数。自定义策略使用各自保存的仓位。按「查看回测」可看具体成交并下载含规则的 JSON 报告。

选择「新建策略」，或者从双均线、通道突破卡片点击「用作模板」。在「策略工厂」中分别添加 1 至 8 个买卖条件，每组可选全部满足或任一满足。比较方式支持高于、低于、含等号的比较以及上穿和下穿。修改规则时自动预览。选择「保存并回测」进入完整回测，或先保存到策略中心再编辑、复制和删除。策略保存在当前浏览器的本地存储中，切换设备、浏览器或站点地址后需要重新配置。

以现货为例，买入组选择全部满足，添加 RSI(14) 低于 30 和 MACD 的 DIF 上穿 DEA。卖出组设置 RSI(14) 高于 70。入场仓位填 20%，止盈填 8%，止损填 3%。收盘价相对买入成交价达到任意一个风控阈值，会独立触发卖出信号，按下一根日线开盘价计入滑点成交，实际盈亏可能超出设置的比例。

- RSI 使用 Wilder 平滑，涨跌都为零时取 50。EMA 使用首个完整窗口的均值初始化，MACD 使用快慢 EMA 之差和差值的信号线。
- 双均线、收盘价与均线可选 MA 或 EMA。通道比较取当日之前的 N 日最高价或最低价。上穿、下穿要求上一日和当日的两侧数值均可用。
- 每条条件在指标有足够的历史数据后生效。空仓时检查开仓条件，持仓时检查相应方向的退出条件。
- 永续合约沿用回测页的方向、杠杆和保证金率。勾选「配置空头条件」可单独设置开空和平空。空仓时若多空同时发出开仓信号则观望。持仓时只有满足退出条件才允许反手，止盈止损只平仓。止盈止损百分比按未乘杠杆的价格变化计算，空头盈利方向为价格下跌。

## 回测口径

| 项目 | 实现 |
| --- | --- |
| 市场范围 | 单标的日线。USDT 本位永续合约支持只做多、只做空和多空切换，按单向持仓、全仓保证金模拟。现货支持多头和空仓。 |
| 信号 | 双均线按快慢线相对位置决定方向。通道策略按此前长周期最高或最低价突破入场，反向突破短周期退出。开仓持有只在首日尝试，选择多空切换时默认持多。 |
| 成交 | 收盘产生的信号在下一根日线开盘成交，反手先平后开。买入加滑点，卖出减滑点，再按成交金额计费。每个基点为 0.01%。 |
| 合约开仓 | 预算为开仓时账户余额乘以保证金预算比例。名义金额上限为预算除以（1 ÷ 杠杆倍数 + 单边手续费率），数量按步长向下取整，低于最小数量或金额则跳过。杠杆可模拟 1 至 125 倍，实际可用上限取决于交易对和风险档位。 |
| 资金费 | 资金费净额为各次结算的总收入，单次收入为负的带符号持仓量乘以结算标记价和资金费率。UTC 零点所在第一分钟的结算归开盘前仓位，其余归当日开盘成交后的持仓。 |
| 强平估算 | 账户权益为余额加按标记价格计算的未实现盈亏。权益低于或等于持仓名义金额乘以固定维持保证金率时，模拟全部平仓，停止交易并保留剩余权益。默认维持保证金率 0.5% 可修改。跳空按开盘标记价格，日内触线按推算的触发价，再计滑点与手续费。日内高低点按先于日内资金费结算处理。实际结果受日内路径、阶梯保证金率和清算费用影响。 |
| 基准 | 永续合约基准按 1 倍杠杆做多持有，同样计入资金费。现货基准按首日开盘价买入持有。策略与基准共享初始资金、仓位预算比例、滑点、手续费和数量步长。 |
| 期末估值 | 合约按收盘标记价估值，现货按现金加收盘持仓市值估值。 |
| 指标 | 年化复合收益为 `(期末权益 / 初始资金)^(每年交易日 / 区间行情数) - 1`。夏普使用相对前一期权益的日收益样本标准差，零波动时显示空值。回撤峰值从初始资金和历日收盘权益中取高点。 |

本版成交模型为固定滑点、固定比例费用和数量步长约束。本版用于历史回测，持仓、资金和成交均为模拟。

## 代码与选型

- [index.html](index.html) 和 [styles.css](styles.css) 提供工作台界面。
- [app.js](app.js) 负责导入、图表和报告。[binance.js](binance.js) 负责币安公开行情。
- [studio.js](studio.js) 管理策略编辑、浏览器存储和预览。[strategies](strategies/) 存放内置策略和条件计算。
- [engine.js](engine.js) 提供 `parseCsv(source)`、`demoBars()` 和 `run(bars, config)`，可独立用 Node.js 加载。
- [开源项目与技能地图](OPEN_SOURCE.md) 包含工具选型、分市场的技术组合和平台扩展阶段。

运行 `node --test tests/*.test.js` 可核对策略条件、止盈止损、资金费、反手、强平、手续费、下单门槛和现货兼容性。

## 发布和更新网站

使用 `sh scripts/build-site.sh` 生成 `dist/`。站点在浏览器中运行，访客导入的 CSV 在本机浏览器处理。

本地仓库的 origin 指向 GitHub 上的 `zhangjiale327/jiale-quantforge`。首次推送时，在本项目目录执行以下命令。

```sh
git push -u origin main
```

更新时提交改动并推送到 `main`。启用下面任一发布方式后，托管服务会自动部署新的提交。

### 公开源码仓库与公开网站

把项目推到自己的 GitHub 仓库，默认分支使用 `main`。在 **Settings → Pages → Build and deployment** 将 Source 选为 **GitHub Actions**。在 **Settings → Secrets and variables → Actions → Variables** 新增仓库变量 `PUBLISH_GITHUB_PAGES`，值为 `true`。在 **Actions → Deploy QuantForge to GitHub Pages** 运行一次部署。之后每次推送到 `main` 都会自动更新，站点地址可在 **Settings → Pages** 查看。

[GitHub Pages 发布来源说明](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

### 私有源码仓库与公开网站

在 **Cloudflare Pages** 中连接自己的私有 GitHub 仓库。生产分支填写 `main`，构建命令填写 `sh scripts/build-site.sh`，输出目录填写 `dist`。首次部署后会得到一个公开的 `pages.dev` 地址。以后推送到 `main` 会自动更新生产站点。访客通过浏览器访问站点，源仓库按 GitHub 的私有权限管理。当前回测逻辑作为浏览器 JavaScript 随网站交付。

[Cloudflare Pages Git 集成说明](https://developers.cloudflare.com/pages/configuration/git-integration/)
