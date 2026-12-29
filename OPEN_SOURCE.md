# 量化开源项目与技能地图

这份清单覆盖个人研究、组合管理、订单执行和生产运维常用的代表性项目。它用项目的职责和适用场景做选型。当前环境未能查询 GitHub API，因此未列 Star 数、最近提交或最新许可证版本。接入时应针对锁定版本查阅 LICENSE、依赖许可证和数据源条款。

## 1. 行情、参考数据和存储

| 项目 | 用途与选型要点 | 代码库 |
| --- | --- | --- |
| AKShare | Python 数据采集，覆盖较多中国市场和宏观来源。生产前需要验证上游稳定性和使用权。 | [官方仓库](https://github.com/akfamily/akshare) |
| Tushare | 中国金融数据的 Python 客户端。实际接口权限取决于服务账号及相应数据权限。 | [官方仓库](https://github.com/waditu/tushare) |
| BaoStock | 中国证券历史数据接口。适合取样核验日线、复权和证券基本资料。 | [官方站点](https://www.baostock.com/) |
| yfinance | Yahoo Finance 数据访问，常用于美股等市场的原型和教学。数据使用遵循上游条款。 | [官方仓库](https://github.com/ranaroussi/yfinance) |
| pandas-datareader | 多个数据源的统一读取接口。能否获取历史序列取决于具体上游。 | [官方仓库](https://github.com/pydata/pandas-datareader) |
| OpenBB | 多提供方的金融研究数据平台。适合需要统一数据接口的研究工具。 | [官方仓库](https://github.com/OpenBB-finance/OpenBB) |
| CCXT | 多交易所市场元数据、行情和交易接口。适合加密资产接入，需按交易所校验精度、限频和订单能力。 | [官方仓库](https://github.com/ccxt/ccxt) |
| Cryptofeed | 加密资产逐笔成交、订单簿等实时数据。适合自建 WebSocket 行情采集。 | [官方仓库](https://github.com/bmoscon/cryptofeed) |
| DuckDB | 嵌入式分析数据库，可直接查询 Parquet，适合本地研究和批量读取。 | [官方仓库](https://github.com/duckdb/duckdb) |
| Apache Arrow | 列式内存格式及跨语言工具。适合 Python、Rust 等组件共享数据。 | [官方仓库](https://github.com/apache/arrow) |
| Polars | 列式 DataFrame 和惰性查询，用于因子计算、批量清洗和对齐。 | [官方仓库](https://github.com/pola-rs/polars) |
| QuestDB | 面向时间序列的数据库。适合有实时写入和跨区间查询需求的行情服务。 | [官方仓库](https://github.com/questdb/questdb) |

## 2. 指标、因子与机器学习

| 项目 | 用途与选型要点 | 代码库 |
| --- | --- | --- |
| pandas | 索引对齐、重采样、窗口统计和研究表格。适合早期研究与指标对账。 | [官方仓库](https://github.com/pandas-dev/pandas) |
| TA-Lib | 经典技术指标的实现及 Python 绑定。接入前用样本核对初始化和缺失值口径。 | [Python 绑定](https://github.com/TA-Lib/ta-lib-python) |
| ta | pandas 上的技术指标库。适合快速研究常见趋势、动量和波动指标。 | [官方仓库](https://github.com/bukosabino/ta) |
| Alphalens Reloaded | 因子分组收益、信息系数和换手分析。适合检验横截面选股信号。 | [官方仓库](https://github.com/stefan-jansen/alphalens-reloaded) |
| Qlib | 因子、模型、预测、回测和实验记录在同一研究框架内衔接。适合系统化多标的研究。 | [官方仓库](https://github.com/microsoft/qlib) |
| FinRL | 金融强化学习研究框架。适合复现实验和比较训练流程。 | [官方仓库](https://github.com/AI4Finance-Foundation/FinRL) |
| scikit-learn | 样本变换、建模和模型评估。时间序列和横截面样本需按时间切分。 | [官方仓库](https://github.com/scikit-learn/scikit-learn) |
| LightGBM | 梯度提升树。常用作横截面收益预测和排序的研究基线。 | [官方仓库](https://github.com/microsoft/LightGBM) |
| statsmodels | 统计检验和计量模型，可用于收益归因回归、时间序列诊断和参数不确定性分析。 | [官方仓库](https://github.com/statsmodels/statsmodels) |

## 3. 回测与仿真

| 项目 | 用途与选型要点 | 代码库 |
| --- | --- | --- |
| vectorbt | 向量化回测和批量参数比较。适合快速筛选，依赖成交顺序时应核对执行口径。 | [开源基础版仓库](https://github.com/polakowo/vectorbt) |
| backtesting.py | 面向 K 线的紧凑策略 API。适合原型、教学和单标的策略对照。 | [官方仓库](https://github.com/kernc/backtesting.py) |
| Backtrader | 事件驱动回测，含行情源、策略、订单和分析器等抽象。适合阅读经典事件模型和已有策略迁移。 | [官方仓库](https://github.com/mementum/backtrader) |
| Zipline Reloaded | Zipline 的延续项目。支持交易日历、数据 bundle 和按交易会话调度。 | [官方仓库](https://github.com/stefan-jansen/zipline-reloaded) |
| LEAN | QuantConnect 的多资产引擎，C# 核心，支持 Python 策略。市价、时间、费用和券商模型适合做对照。 | [官方仓库](https://github.com/QuantConnect/Lean) |
| NautilusTrader | Rust 核心和 Python 接口的事件驱动交易系统。适合研究与模拟执行共享订单和事件模型。 | [官方仓库](https://github.com/nautechsystems/nautilus_trader) |
| HftBacktest | 面向高频订单簿回放和仿真，包含延迟与队列位置模型。需要相应粒度的市场数据。 | [官方仓库](https://github.com/nkaz001/hftbacktest) |
| ABIDES | 代理驱动市场模拟，用于实验撮合、参与者行为与延迟。适合做市场微观结构研究。 | [原始项目](https://github.com/abides-sim/abides) |
| bt | 以权重分配和再平衡为主的策略回测。适合组合配置方案。 | [官方仓库](https://github.com/pmorissette/bt) |
| CVXPortfolio | 组合优化与多期交易模拟，适合研究交易成本、持有成本和组合约束。 | [官方仓库](https://github.com/cvxgrp/cvxportfolio) |

## 4. 交易平台、执行和专用框架

| 项目 | 用途与选型要点 | 代码库 |
| --- | --- | --- |
| VeighNa | 中国市场交易框架，采用网关和事件驱动架构。适合核对期货及国内交易接口适配。 | [vn.py 官方仓库](https://github.com/vnpy/vnpy) |
| RQAlpha | 中国市场量化回测框架。适合了解 A 股和期货的交易模型与扩展机制。 | [官方仓库](https://github.com/ricequant/rqalpha) |
| QSTrader | 事件驱动的量化研究和组合框架。适合作为订单、资金和组合边界的实现参考。 | [官方仓库](https://github.com/mhallsmoore/qstrader) |
| Freqtrade | 加密资产策略回测、优化和纸面交易，带相应交易机器人工作流。 | [官方仓库](https://github.com/freqtrade/freqtrade) |
| Hummingbot | 加密资产做市和执行框架，适合研究连接器、限价订单和库存管理。 | [官方仓库](https://github.com/hummingbot/hummingbot) |
| Jesse | 加密资产策略研发和回测框架。扩展运行能力按具体版本及组件核查。 | [官方仓库](https://github.com/jesse-ai/jesse) |
| StockSharp | .NET 交易框架，含连接器和交易应用组件。适合 C# 技术栈。 | [官方仓库](https://github.com/StockSharp/StockSharp) |
| QuickFIX | FIX 协议引擎。适合需要处理序号、会话状态和重连的机构接入。 | [C++ 官方仓库](https://github.com/quickfix/quickfix) |
| IBKR TWS API | Interactive Brokers 的官方客户端源码与接口参考。券商接口源码按其协议使用，单独核对授权。 | [IBKR 仓库](https://github.com/InteractiveBrokers/tws-api-public) |

## 5. 组合优化、风险与绩效

| 项目 | 用途与选型要点 | 代码库 |
| --- | --- | --- |
| PyPortfolioOpt | 均值方差、风险模型和投资组合权重。适合实现优化基线。 | [官方仓库](https://github.com/robertmartin8/PyPortfolioOpt) |
| Riskfolio-Lib | 多种风险度量、风险预算及分层组合方法。适合组合风险对比。 | [官方仓库](https://github.com/dcajasn/Riskfolio-Lib) |
| skfolio | 采用 scikit-learn 风格 API 的组合优化。适合统一交叉验证与组合比较。 | [官方仓库](https://github.com/skfolio/skfolio) |
| CVXPY | 凸优化建模，用于换手、行业权重、杠杆和交易预算限制。 | [官方仓库](https://github.com/cvxpy/cvxpy) |
| QuantStats | Python 策略绩效指标与 HTML 报告。输入收益序列需统一频率和基准。 | [官方仓库](https://github.com/ranaroussi/quantstats) |
| pyfolio Reloaded | 收益、回撤、交易与仓位分析，适合研究报告和归因诊断。 | [官方仓库](https://github.com/stefan-jansen/pyfolio-reloaded) |
| Empyrical Reloaded | 收益、风险和绩效指标库，可用于与回测引擎结果对账。 | [官方仓库](https://github.com/stefan-jansen/empyrical-reloaded) |
| QuantLib | 利率、债券、期权、曲线构建和定价。适合衍生品估值和风险敏感度。 | [官方仓库](https://github.com/lballabio/QuantLib) |
| Open Source Risk Engine | 面向衍生品估值和组合风险的风险分析框架。适合场景风险与敞口分析。 | [官方项目](https://github.com/OpenSourceRisk/Engine) |

## 6. 实验管理与运维

| 项目 | 用途与选型要点 | 代码库 |
| --- | --- | --- |
| Optuna | 参数搜索与实验比较。参数选择应限制在训练区间，保留独立的样本外评估。 | [官方仓库](https://github.com/optuna/optuna) |
| MLflow | 记录训练参数、评估指标和模型制品。适合有模型训练和治理需求的研究系统。 | [官方仓库](https://github.com/mlflow/mlflow) |
| Dagster | 数据摄取、校验、回测任务调度和数据资产依赖。 | [官方仓库](https://github.com/dagster-io/dagster) |
| Apache Airflow | 批处理编排，适合团队已有 DAG 工作流时复用。 | [官方仓库](https://github.com/apache/airflow) |
| Prometheus | 指标采集和告警，适合监控行情新鲜度、任务积压和订单执行延迟。 | [官方仓库](https://github.com/prometheus/prometheus) |
| Grafana | 展示运行指标、告警和风险监控面板。 | [官方仓库](https://github.com/grafana/grafana) |
| Streamlit | 快速搭建 Python 研究界面，适合需要直接操作 DataFrame 和模型的内部工具。 | [官方仓库](https://github.com/streamlit/streamlit) |
| FastAPI | Python API 服务，可用于策略试验、数据查询和作业管理。 | [官方仓库](https://github.com/fastapi/fastapi) |

## 技能与练习

| 技能 | 可以验收的练习 |
| --- | --- |
| Python、NumPy、pandas 或 Polars、SQL | 写一条可复跑的日线清洗任务，记录原始来源、复权方式和校验结果。 |
| 市场和交易规则 | 为一个市场定义交易日历、最小变动单位、手数、费用、停牌和下单限制。 |
| 时点数据和复权 | 用一次分红或拆股样例对账原始股价、复权序列、份额和现金流。为成分股保存生效时间。 |
| 信号与因子 | 用移动平均和突破做时序基线，做一份因子分组收益与 IC 报告。 |
| 回测与撮合 | 手算至少一笔隔日成交和手续费，检验信号时间、成交价格与现金流水。 |
| 样本外研究 | 按时间做训练、验证和测试划分。记录参数，评估换手与交易成本敏感性。 |
| 组合与风险 | 制作带行业约束、仓位限制和换手约束的组合，对比基准和资金暴露。 |
| 执行与对账 | 在模拟环境处理订单撤改、部分成交、断线重连和重复回报，对齐内部与外部持仓。 |
| 工程与运维 | 保存数据指纹、策略版本、配置、日志和成交结果。带着固定样本重跑一次并对账。 |

## 按市场选型

| 研究方向 | 推荐组合 | 优先验证 |
| --- | --- | --- |
| A 股日线和选股 | AKShare 或有权限的 Tushare → Parquet + DuckDB → RQAlpha。机器学习研究需要统一流程时评估 Qlib。 | 交易日、复权、停牌、涨跌停、分方向费用、T+1、标的池成分生效时间。 |
| 美股或全球多资产 | 已获许可的行情 → LEAN。需要纯 Python 组合研究时评估 Zipline Reloaded 或 CVXPortfolio。 | 交易时段、拆分分红、退市资产、汇率和合约乘数。 |
| 加密资产 | CCXT → Freqtrade 或 NautilusTrader。做市研究可评估 Hummingbot，盘口回放可评估 HftBacktest。 | 市场精度、限频、资金费率、交易所状态和订单簿连续性。 |
| 中国期货 | 交易日历和合约映射 → VeighNa，研究与交易分别验证连续合约、实际合约及换月。 | 夜盘会话、手续费方向、保证金、合约乘数和交割约束。 |
| 期权、利率与风险 | 参考数据及波动率面 → QuantLib。组合层场景与敞口可评估 Open Source Risk Engine。 | 估值日、曲线约定、交易所日历、波动率口径和情景敏感度。 |

## QuantForge 扩展阶段

1. **首版已实现**。行情校验 → 策略信号 → 开盘成交 → 现金与持仓台账 → 绩效和报告。复用开源项目中常见的事件时序与基准对照设计，核心和界面直接用 JavaScript 实现。
2. **市场数据和研究后端**。先选目标市场和数据权限。用 DuckDB + Parquet 管理版本化数据，通过 API 提交回测和查看记录。用固定样本比较基准、成交、费用、权益与持仓。
3. **多标的和组合**。补齐企业行动、交易日历、标的池、组合排程和样本外研究。根据市场选择 RQAlpha、LEAN 或 NautilusTrader 中的一个执行引擎。
4. **模拟执行和运维**。增加事件回放、限额、部分成交、订单状态与对账。接券商或交易所时按实际接口、风控及运行要求验收。
