# morpho-vault-radar

**以太坊主网 Morpho MetaMorpho 金库：底层抵押物穿透、白盒六维风险评分与正六边形雷达监控看板。**

*Collateral look-through, 6-dimension white-box risk scorecard, hexagon radar chart, and counterfactual stress testing for Ethereum mainnet Morpho MetaMorpho vaults.*

> **上游项目声明 / Upstream Attribution**  
> 本项目基于开源项目 [`mkzung/morpho-vault-counterfactuals`](https://github.com/mkzung/morpho-vault-counterfactuals)（作者 Max Gorbuk，[MIT License](LICENSE)）进行二次开发与前端/风控可视化扩展，完整保留了原项目核心反事实检测引擎（`src/mvcf`）与全部单元测试，并保留原 MIT 许可证声明。

---

## 本仓库新增与扩展功能

在原项目 6 大反事实风险检测器基础上，新增了面向日常研究与对比决策的交互式能力：

1. **中英双语前端界面（默认中文）**：全界面汉化，所有压力参数与 DeFi 术语均配通俗解释，支持右上角菜单（`⋮`）一键切换 `中文 / English`。
2. **预置 12 个以太坊主网代表性 Morpho 金库 + SQLite 静默后台同步**：按金库名称直接切换（涵盖 `Steakhouse`、`Gauntlet Prime / Core / RWA / Frontier`、`Smokehouse`、`Yearn` 等蓝筹、Pendle PT 套娃、链上美股/RWA、USDT/WETH/DAI 金库），同时支持手动输入任意主网金库合约地址；服务端单进程后台守护线程每 5 分钟静默同步至 SQLite（WAL 模式 + gzip 压缩），前端只读查询、用户无法主动触发全站刷新。
3. **底层抵押市场穿透与风险分层表**：自动解析 50+ 主网常见抵押品符号（如 `wstETH`、`cbBTC`、`XAUt`、`syrupUSDC`、`SPYon`、`QQQon`、`TSLAon`、各类 `PT-*`），按 `T1 蓝筹` / `T2 生息衍生` / `T3 套娃·RWA·未知` 分层展示供给、借出、闲置流动性、利用率与清算线（LLTV）。
4. **白盒六维风险评分（0–100 / A–D 级）与正六边形雷达图**：
   - 六个维度：**抗预言机穿仓（20%）**、**流动性与抗挤兑（20%）**、**底层抵押物品质（20%）**、**抗暴跌清算（15%）**、**借款人安全垫（15%）**、**存户分散度（10%）**；
   - 引入 **一票否决红线封顶**（利用率 > 100% 封顶 40 分；预言机冻结坏账 > 5% 封顶 60 分；大户撤资排期 > 50% 封顶 65 分）；
   - 矢量 SVG 正六边形雷达图 + 醒目的白盒扣分诊断卡片 + 实时 APY（净 APY）拉取展示。
5. **12 大主网金库一键横向对比榜**：在第二标签页批量拉取并按当前压力参数统一打分，提供「综合安全分 vs 实时 APY」性价比象限散点图。
6. **修复敏感性压力曲线横坐标排序**：改用 Altair 数值坐标轴，确保下跌幅度严格升序（`2% → 50%` / `2% → 25%`）并补全百分比纵轴与 Hover 提示。

---

## 快速启动（Quick Start）

需要 Python 3.10+（推荐 Python 3.12 + `uv` 或 `pip`），**纯只读分析，无需私钥、无需付费 API Key**：

```bash
git clone https://github.com/elvisding0307/morpho-vault-radar.git
cd morpho-vault-radar

# 使用 uv（推荐）
uv venv .venv
uv pip install --python .venv/bin/python -e ".[dev,streamlit]"

# 启动交互式看板（浏览器访问 http://127.0.0.1:8501）
.venv/bin/streamlit run streamlit_app.py
```

也可以直接使用命令行工具（CLI）：

```bash
# 运行全部离线单元测试（80 项）
.venv/bin/pytest tests/

# 拉取主网 Steakhouse USDC 实时分析报告
.venv/bin/mvcf analyze --vault 0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB
```

---

## 核心检测器与架构（源自上游 `mvcf`）

| 检测器 | 回答的反事实风控问题 |
| :--- | :--- |
| `OracleFreezeReplay` | 若预言机冻结期间抵押物下跌 X%，有多少债务会跌穿坏账红线？ |
| `CollateralCascade` | 若抵押物单区块暴跌 -10%/-20%/-30%，有多少债务触发清算，池内闲置资金是否够吸收？ |
| `DepositorExitShock` | 若前 N 大存户同时赎回，有多少比例会被迫进入提现排期？ |
| `UtilizationInversion` | 有多少底层市场已超过利用率警戒线（默认 92%），面临利率飙升与挤兑？ |
| `LiquidationLatency` | 在当前 Gas 与 ETH 价格下，有多少小额债务因清算无利可图而滞留？ |
| `LTVDistributionStress` | 当前有多少借款距离清算线（LLTV）不足 5 个百分点？ |

- **数据来源**：公开只读 Morpho Blue GraphQL API（`https://blue-api.morpho.org/graphql`，当前默认以太坊主网 `chainId = 1`），以及 `data/fixtures/` 离线复现快照。
- **核心模块**：
  - `src/mvcf/`：上游反事实检测器、Pydantic 领域模型、Morpho GraphQL 抓取与报告导出；
  - `dashboard_scoring.py`：白盒六维评分模型、抵押物风险分层、实时 APY 拉取与 SVG 正六边形雷达图；
  - `vault_store.py`：SQLite（WAL 模式）快照持久化、历史趋势摘要记录与单进程后台静默同步守护线程；
  - `streamlit_app.py`：中英双语交互式看板与 12 金库横向对比页。

---

## 许可协议 / License

本项目沿用上游的 **MIT License**，详见 [LICENSE](LICENSE)。
