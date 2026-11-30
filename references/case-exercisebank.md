# 案例：自题（ExerciseBank）

一个已经上线的实例，用来给上面的流程提供具体写法。看代码时按这里给的路径找。

## 一、定位与技术栈

- **产品**：成人本科学位英语备考工具，自用为主；中文名「自题」，英文名 ExerciseBank。
- **形态**：H5 优先（uni-app 一套代码，可再出 App/小程序），移动端竖屏。
- **仓库结构**：`D:\Code\uniapp\ExerciseBank`

| 层 | 技术 | 说明 |
|---|---|---|
| 前端 | uni-app + Vue3 `<script setup>` + TS + Pinia | `app/src`，构建产物复制到 `worker/public` |
| 后端 | Cloudflare Pages Functions | `worker/functions/api/[[path]].js` 单文件路由表 |
| 数据 | Cloudflare D1（SQLite） | `worker/migrations`，绑定名 `DB` |
| 部署 | `wrangler pages deploy` | 前后端同源，无跨域、无独立域名配置 |
| 测试 | Playwright | `scripts/e2e-*.mjs`，逐个功能 |

**关键取舍**：文件解析（Excel/Word）放在客户端，只上传结构化 JSON。原因：Workers 免费版单请求 CPU 只有 10ms，服务端解析一份 200 题的 Excel 必然超时。代价是客户端要带 `xlsx` / `mammoth`，所以**必须动态 import**，绝不能进首屏包。

## 二、目录与责任

```
app/
  src/pages/           页面（index 首页 / banks 题库 / wrong 错题 / mine 我的 / practice 练习 / import 导入 / search 智能配题 / result …）
  src/components/      AppFooter 等全局组件（easycom 自动注册，无需 import）
  src/practice/        store.ts（会话/判分）、offline.ts（离线缓存）、grading.ts
  src/api/index.ts     统一请求层（token 注入、401 回调、超时）
  src/store/user.ts    登录态（token 从本地存储初始化，restore 并发单例）
  src/router/guard.ts  requireAuth + 导航拦截
  src/ai/config.ts     AI 配置组（组 → 多个模型）
  src/settings/index.ts 做题偏好（字号、即时判定）
  vite.config.ts       构建期注入：骨架屏、chunk 改名、首屏预加载、解析器 meta、SW 拷贝
worker/
  functions/api/[[path]].js  全部接口
  functions/_lib/            ai.js / auth.js / import.js / storage.js
  migrations/                D1 迁移
  public/                    部署目录（= H5 产物 + _headers + _routes.json + sw.js）
scripts/                     e2e、构建工具、部署
```

## 三、数据与接口约定

- **表**：`users`、`exams`（考试档案）、`banks`（题库）、`papers`（试卷）、`passages`（阅读材料）、`questions`、`review_items`（间隔重复）、`stats_daily`（每日统计）、`snapshots`（抓取快照）。
- **去重**：题目指纹 `(bank_id, fingerprint)` 唯一索引 + `INSERT OR IGNORE`，重复导入不产生重复行，返回值区分 `inserted / skipped`。
- **删除语义**：题库软删（`deleted_at`），试卷**硬删**（否则重新导入同一套卷会撞唯一键）。删试卷后要重算 `question_count` 并清掉无题的 passage。
- **批量上限**：题库 90、试卷 50、解析 90——都卡在 D1 的 100 参数上限以内，超限返回 422。
- **鉴权**：`requireUser(ctx)` 统一校验 JWT；所有按 id 取数的接口都要再验一次归属（`owner_id === ctx.user.sub`），不能只靠前端不传。
- **接口分组**：认证（login/register/me）、档案、题库/试卷、题目、练习会话、统计、导入、AI（models/test/explain）、抓取。
- **首页聚合**：`GET /api/home` 一次返回 exams + banks + stats，服务端 `Promise.all` 三组查询；统计内部 4 条 SQL 也并行。

## 四、前端实现要点

- **登录态**：`store.token` 在 `state()` 初始化时就读本地存储；`restore()` 用模块级 Promise 做并发单例；`/api/me` 的核验**不 await**，避免首屏被一次往返拖住。
- **阅读题版式**：按 `passageId` 分组，原文 `position: sticky` 固定在顶部，题目在下方逐题排列；切换下一组才换原文。
- **解析按需加载**：题目接口默认不返回 `analysis`，进入解析/判分时才 `POST /api/questions/explain` 批量拉取，缓存在 `analysisCache`（内存 + 本地），不进首屏。
- **判分**：单选/判断「选中即判定」，多选需点「确认」；逐题 `judgeOne`，不整卷提交。
- **AI 配置**：`AiConfig { groups: AiGroup[] }`，组含厂商名、baseUrl、密钥，组内多个模型 id；单模型可测试、编辑、排序；测试结果会记录 `lastError` 与「已省略的参数」。
- **页脚**：`AppFooter` `position: fixed; bottom: 0`，tab 页才让出 tabBar 高度；页面底部放等高占位块；H5 用 `location.hash` 判断当前路由。
- **设置**：`exb_settings` → `{ fontSize, instantFeedback }`，练习页通过 class 切换字号。

## 五、构建期注入（`app/vite.config.ts`）

五个插件，顺序即依赖关系：

1. `fixVendorChunkNames` — 把 `..-node_modules-*` 改名为合法文件名，并把引用改为绝对路径。
2. `injectBootSkeleton` — 往 HTML 注入纯静态骨架屏，`#app` 出现可见文字后移除（不能在挂载时移除，那时还是白屏）。
3. `injectParserChunkMeta` — 把 xlsx/mammoth 的 chunk URL 与大小写进 `window.__EXB_PARSER_CHUNKS__`，导入页可显示真实下载进度。
4. `injectFirstScreenPreload` — **`closeBundle` 阶段**注入 `modulepreload`（首页 / AppFooter / 登录页）、页面 CSS、品牌图 preload。
5. `copyServiceWorker` — 把 `sw.js` 复制到产物根目录（否则线上 `/sw.js` 为空，SW 从未生效过）。

## 六、脚本清单

| 脚本 | 用途 |
|---|---|
| `scripts/deploy.sh` | 构建 → 同步 → 部署（一条命令跑完全流程） |
| `scripts/build-logo.mjs` | 用 Playwright canvas 从原图裁多尺寸图标（去水印 + 圆角） |
| `scripts/gen-tabbar-icons.mjs` | 生成 tabBar 图标 |
| `scripts/check-parity.mjs` | 校验前端与服务端指纹算法一致 |
| `scripts/e2e-*.mjs` | 各功能回归（见 `testing.md` 的表） |
| `scripts/test-ai-params.mjs` / `test-jwt.mjs` | 纯逻辑单测 |

## 七、这个项目踩过、已经修好的坑

- D1 参数上限 → 批量接口一律 90 一批（见 `pitfalls.md` #1）。
- 删除收尾语句占位符错位 → 500 但数据已删；各建一套占位符 + try/catch（#2）。
- 试卷软删导致无法重新导入 → 改硬删（#4）。
- 首页与登录页引 1024 原图 780KB → 换 160px（性能，`performance.md`）。
- 首屏 chunk 链式加载 → `modulepreload`（同上）。
- 页脚在非 tab 页悬空 → 按路由判断是否让出 tabBar（#8）。
- 品牌改名后 H5 标题被 `pages.json` 覆盖 → 改 `navigationBarTitleText`，而不是只改 `index.html`。

## 八、已知遗留（下一次接手先看这里）

| 项 | 状态 | 说明 |
|---|---|---|
| 完形/完成对话题干仍是「第 N 空」 | 待修 | 需改 `app/src/import/parser.ts` 的题干拼装；原始 docx 已不在，要用新样本回归 |
| 真实 LLM 生成质量未验证 | 待验证 | 当时无可用 key，只验证了接口与降级逻辑 |
| 大陆访问 `pages.dev` 间歇超时 | 无解（代码层） | 首字节 5~10s；只能绑自定义域名缓解 |
| 首页「抓取近三年真题」死占位 | 待确认 | 显示「M4 开放」，未实现 |
| 测试数据残留 | 待清理 | 线上有 `E2E自测-*` / `M3自测-*` 测试题库 |
| App `appid` 为空、版本号 0.1.0/100 | 未规范 | 出 App 前必须补 |

## 九、环境与账号

- Node 20（`export PATH=/d/NVM/nodejs:$PATH`），wrangler 3.114.x，token 在 `~/.exb_cf_token`。
- 测试账号与项目库 id 见 README，不写进技能文件（避免随包分发账号）。
