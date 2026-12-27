# morpho-vault-radar

**多链 Morpho MetaMorpho（V1 & V2）金库：底层抵押物穿透、白盒六维风险评分与正六边形雷达监控看板（支持 Ethereum / Base / Arbitrum One）。**

*Multi-chain collateral look-through, 6-dimension white-box risk scorecard, hexagon radar chart, and counterfactual stress testing for Morpho MetaMorpho (V1 & V2) vaults on Ethereum, Base, and Arbitrum One.*

> **上游项目声明 / Upstream Attribution**  
> 本项目基于开源项目 [`mkzung/morpho-vault-counterfactuals`](https://github.com/mkzung/morpho-vault-counterfactuals)（作者 Max Gorbuk，[MIT License](LICENSE)）进行二次开发与前端/风控可视化扩展，完整保留了原项目核心反事实检测引擎（`src/mvcf`）与全部单元测试，并保留原 MIT 许可证声明。

---

## 本仓库新增与扩展功能

在原项目 6 大反事实风险检测器基础上，新增了面向日常研究与对比决策的交互式能力：

1. **中英双语前端界面（默认中文）**：全界面汉化，所有压力参数与 DeFi 术语均配通俗解释，支持右上角菜单（`⋮`）一键切换 `中文 / English`。
2. **多链预置金库（Ethereum 12 个 + Base 10 个 + Arbitrum One 9 个，兼容 V1 & V2）+ 15 分钟内存 LRU 缓存**：支持侧边栏一键切换 `Ethereum 主网`、`Base` 与 `Arbitrum One`，同时支持手动输入任意链上 MetaMorpho V1/V2 金库合约地址；通过 Morpho 新版 REST API（`/v0`、`/v1`）按需查询，无需数据库，同一金库 15 分钟内共享缓存并采用上限 64 条的 LRU 淘汰机制。
3. **底层抵押市场穿透与风险分层表**：通过 Morpho REST `/v0/tokens` 自动解析并内存缓存任意链上的底层抵押品符号（如 `wstETH`、`cbBTC`、`PAXG`、`XAUt0`、`syrupUSDG`、`SPYon`、`QQQon`、`PT-*` 等），按 `T1 蓝筹` / `T2 生息衍生` / `T3 套娃·RWA·未知` 分层展示供给、借出、闲置流动性、利用率与清算线（LLTV）。
4. **白盒六维风险评分（0–100 / A–D 级）与正六边形雷达图**：
   - 六个维度：**抗预言机穿仓（20%）**、**流动性与抗挤兑（20%）**、**底层抵押物品质（20%）**、**抗暴跌清算（15%）**、**借款人安全垫（15%）**、**存户分散度（10%）**；
   - 引入 **一票否决红线封顶**（利用率 > 100% 封顶 40 分；预言机冻结坏账 > 5% 封顶 60 分；大户撤资排期 > 50% 封顶 65 分）；
   - 矢量 SVG 正六边形雷达图 + 醒目的白盒扣分诊断卡片 + 实时 APY（净 APY）拉取展示。
5. **按链一键横向对比榜**：在第二标签页按当前压力参数统一打分对比所选网络全部预置金库，提供「综合安全分 vs 实时 APY」性价比象限散点图。
6. **修复敏感性压力曲线横坐标排序**：改用 Altair 数值坐标轴，确保下跌幅度严格升序（`2% → 50%` / `2% → 25%`）并补全百分比纵轴与 Hover 提示。

---

## 快速启动（Quick Start）

### 方式一：纯前端静态版（推荐 · 零后端、零数据库、零服务器状态）

所有 Morpho REST API 请求与 BigInt 反事实风控计算、15 分钟浏览器 LRU 缓存全部在用户浏览器本地完成，可直接托管至任意静态空间（Nginx / Cloudflare Pages / Vercel / GitHub Pages）：

```bash
cd web
npm install

# 本地开发预览（http://127.0.0.1:5173）
npm run dev

# 打包纯静态产物至 web/dist/（gzip 后仅 ~103 KB）并本地预览（http://127.0.0.1:8501）
npm run build && npm run preview

# 运行前端引擎单元测试
npm test
```

### 方式二：Python CLI 与 Streamlit 看板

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
# 运行全部离线单元测试
.venv/bin/pytest tests/

# 拉取主网 / Base / Arbitrum 金库实时分析报告（支持 --chain-id）
.venv/bin/mvcf analyze --vault 0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB --chain-id 1
.venv/bin/mvcf analyze --vault 0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61 --chain-id 8453
.venv/bin/mvcf analyze --vault 0x390c1bb01F3F627144a40617e287d4cE3D5aBCfa --chain-id 42161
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

- **数据来源**：公开只读 Morpho REST API（`https://api.morpho.org/v0` & `/v1`，支持 Ethereum `1`、Base `8453`、Arbitrum One `42161` 及 Vault V1 / V2），以及 `data/fixtures/` 离线复现快照。
- **核心模块**：
  - `web/`：**纯前端 React + TypeScript + Vite 静态应用**（浏览器直连 Morpho REST v0/v1 API、原生 `BigInt` 6 大反事实检测器与六维评分、SVG 正六边形雷达图、压力曲线、横向对比象限图，以及 15 分钟浏览器内 TTL + 64 条 LRU + Singleflight 缓存，**零后端状态**）；
  - `src/mvcf/`：Python 核心反事实检测器、Pydantic 领域模型、Morpho REST v0/v1 多链抓取与 CLI 报告导出；
  - `dashboard_scoring.py` / `vault_cache.py` / `streamlit_app.py`：Python Streamlit 版交互看板。

---

## 许可协议 / License

本项目沿用上游的 **MIT License**，详见 [LICENSE](LICENSE)。
