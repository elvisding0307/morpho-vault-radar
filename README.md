# morpho-vault-radar

**多链 Morpho MetaMorpho（V1 & V2）金库：底层抵押物穿透、白盒六维风险评分与正六边形雷达监控看板（支持 Ethereum / Base / Arbitrum One，纯前端零后端状态）。**

*Multi-chain collateral look-through, 6-dimension white-box risk scorecard, hexagon radar chart, and counterfactual stress testing for Morpho MetaMorpho (V1 & V2) vaults on Ethereum, Base, and Arbitrum One — 100% client-side static web app.*

> **上游项目声明 / Upstream Attribution**  
> 本项目基于开源项目 [`mkzung/morpho-vault-counterfactuals`](https://github.com/mkzung/morpho-vault-counterfactuals)（作者 Max Gorbuk，[MIT License](LICENSE)）进行二次开发与纯前端风控可视化重构，保留了原项目核心反事实检测引擎（`src/mvcf`）与全部离线单元测试，并保留原 MIT 许可证声明。

---

## 核心特性

1. **纯前端静态架构（零后端 / 零数据库 / 零私钥）**：
   - 所有 Morpho REST API（`/v0` & `/v1`）请求、原生 `BigInt` 反事实计算、白盒六维评分与 15 分钟 TTL + 64 条严格 LRU 缓存全部在用户浏览器本地执行；
   - 打包产物位于 `web/dist/`（gzip 后仅 ~103 KB），可直接托管至任意静态空间（Nginx / Cloudflare Pages / Vercel / GitHub Pages），服务端完全只读、无状态。
2. **多链预置金库（Ethereum 12 个 + Base 10 个 + Arbitrum One 9 个，兼容 V1 & V2）**：
   - 支持侧边栏一键切换 `Ethereum`、`Base` 与 `Arbitrum One`，同时支持手动输入任意链上 MetaMorpho V1/V2 金库合约地址实时分析。
3. **底层抵押市场穿透与风险分层表**：
   - 通过 Morpho REST `/v0/tokens` 自动解析任意链上底层抵押品符号（如 `wstETH`、`cbBTC`、`PAXG`、`XAUt0`、`syrupUSDG`、`SPYon`、`QQQon`、`PT-*` 等），按 `T1 蓝筹` / `T2 生息衍生` / `T3 套娃·RWA·未知` 分层展示供给、借出、闲置流动性、利用率与清算线（LLTV）。
4. **白盒六维风险评分（0–100 / A–D 级）与矢量正六边形雷达图**：
   - 六个维度：**抗预言机穿仓（20%）**、**流动性与抗挤兑（20%）**、**底层抵押物品质（20%）**、**抗暴跌清算（15%）**、**借款人安全垫（15%）**、**存户分散度（10%）**；
   - 引入 **一票否决红线封顶**（利用率 > 100% 封顶 40 分；预言机冻结坏账 > 5% 封顶 60 分；大户撤资排期 > 50% 封顶 65 分）；
   - 自研矢量 SVG 正六边形雷达图、白盒扣分诊断卡片、敏感性压力曲线与实时 APY（净 APY）展示。
5. **按链一键横向对比榜与双语 / 主题切换**：
   - 在第二标签页按当前压力参数统一打分对比所选网络全部预置金库，提供「综合安全分 vs 实时 APY」可点击象限散点图；
   - 右上角菜单（`⋮`）支持一键切换 `中文 / English` 与 `跟随系统 / 浅色 / 深色` 主题。

---

## 快速启动（Quick Start）

### 1. 纯前端 Web 应用（主力对外版本）

需要 Node.js 20+：

```bash
cd web
npm install

# 本地开发模式（http://127.0.0.1:5173）
npm run dev

# 打包纯静态产物至 web/dist/ 并在 8501 端口预览（http://127.0.0.1:8501）
npm run build && npm run preview

# 运行前端类型检查与单元测试
npm run typecheck && npm test
```

### 2. Python 核心引擎与命令行工具（CLI）

需要 Python 3.10+（推荐 Python 3.12 + `uv`），**纯只读分析，无需私钥与 API Key**：

```bash
uv venv .venv
uv pip install --python .venv/bin/python -e ".[dev]"

# 运行全部离线单元测试、lint 与类型检查
.venv/bin/ruff check src tests
.venv/bin/mypy src/mvcf
.venv/bin/pytest tests/

# 拉取主网 / Base / Arbitrum 金库实时分析报告（支持 --chain-id）
.venv/bin/mvcf analyze --vault 0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB --chain-id 1
.venv/bin/mvcf analyze --vault 0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61 --chain-id 8453
.venv/bin/mvcf analyze --vault 0x390c1bb01F3F627144a40617e287d4cE3D5aBCfa --chain-id 42161
```

---

## 项目结构

```text
morpho-vault-radar/
├── web/                        # 纯前端静态应用（React 19 + TypeScript + Vite 6 + Vitest）
│   ├── src/
│   │   ├── engine/             # Morpho REST v0/v1 客户端、BigInt 六大检测器、六维评分、15m LRU 缓存
│   │   ├── components/         # Sidebar、Scorecard、HexagonRadar、MarketsTable、SweepChart、ScatterChart 等
│   │   ├── data/               # 三链预置金库列表与中英双语文案
│   │   ├── utils/              # 金额 / 时间 / APY / TVL 格式化工具
│   │   └── styles.css          # 浅色 / 深色主题样式表
│   └── package.json
├── src/mvcf/                   # Python 核心反事实风控引擎、Pydantic 领域模型与 CLI
├── tests/                      # Python 离线单元测试套件
├── data/fixtures/              # 离线复现测试快照
├── Makefile                    # 前后端统一构建 / 测试 / Lint 命令入口
├── pyproject.toml              # Python 包配置
└── LICENSE                     # MIT License
```

---

## 核心检测器（源自上游 `mvcf`）

| 检测器 | 回答的反事实风控问题 |
| :--- | :--- |
| `OracleFreezeReplay` | 若预言机冻结期间抵押物下跌 X%，有多少债务会跌穿坏账红线？ |
| `CollateralCascade` | 若抵押物单区块暴跌 -10%/-20%/-30%，有多少债务触发清算，池内闲置资金是否够吸收？ |
| `DepositorExitShock` | 若前 N 大存户同时赎回，有多少比例会被迫进入提现排期？ |
| `UtilizationInversion` | 有多少底层市场已超过利用率警戒线（默认 92%），面临利率飙升与挤兑？ |
| `LiquidationLatency` | 在当前 Gas 与 ETH 价格下，有多少小额债务因清算无利可图而滞留？ |
| `LTVDistributionStress` | 当前有多少借款距离清算线（LLTV）不足 5 个百分点？ |

---

## 许可协议 / License

本项目沿用上游的 **MIT License**，详见 [LICENSE](LICENSE)。
