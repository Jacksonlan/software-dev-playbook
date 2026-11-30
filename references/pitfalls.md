# 踩坑与排查手册

每条按「症状 → 原因 → 修法」组织。带 `[案例]` 的是自题项目里真实发生过的，可直接作为样例代码参考。

---

## 一、数据库 / SQL

### 1. 绑定参数超过上限，报 `variable number must be between ?1 and ?100`

- **症状**：批量查询/删除时 500，报占位符越界；或 `too many SQL variables`。
- **原因**：D1 / SQLite 单条语句最多 100 个绑定参数（整个请求上限 500）。`WHERE id IN (?1…?200)` 直接超限。
- **修法**：按 90 一批切分后逐批执行，结果合并。批量接口同时在服务端限制 `ids.length` 上限并返回 422，避免客户端传 1000 条把 Worker 拖死。
- **衍生坑**：分片后要注意「最后一次不满 90」的边界，以及空数组直接短路返回。

### 2. `Wrong number of parameter bindings` 但数据已经写进去了

- **症状**：接口 500，但刷新后发现删除/更新其实生效了。用户以为失败会重复操作。
- **原因**：一个函数里复用了几条不同语句的 `?1 ?2 …` 占位符，编号错位（`?2` 之后又来一个 `?1`）。
- **修法**：每条语句各自建一套占位符；收尾逻辑（重算计数、清孤儿数据）包在 try/catch 里，失败只记日志不影响主结果；接口返回体带上「实际影响了多少行」。

### 3. 幂等：重复导入产生重复数据

- **修法**：`(业务唯一键) UNIQUE` 索引 + `INSERT OR IGNORE`，并把「插入前有几条 / 插入后有几条」的差值作为 `inserted` 返回给前端。不要靠前端判重，前端刷新后就忘了。

### 4. 软删导致「删了还能导进来 / 导不进来但列表也没有」

- **症状**：删除后重新导入，提示重复；或删除后列表消失但重新导入报冲突。
- **原因**：唯一索引包含已软删（`deleted_at` 非空）的行。
- **修法**：想清楚语义——「用户删掉、之后可能重新导入」的数据必须**硬删**；只有需要留档的才软删，且唯一索引要排除软删行（或删除时把唯一键加后缀）。查询侧所有 `WHERE` 都要带 `deleted_at IS NULL`，漏一处就会出现幽灵数据。

---

## 二、Cloudflare Pages / Worker

### 5. 文件名以 `..` 开头，请求返回 HTML 而不是 JS

- **症状**：页面能打开，点某个功能报 `Failed to resolve module specifier '..-node_modules-xxx.js'`。
- **原因**：Vite 给 node_modules 动态 import 生成的 chunk 名形如 `..-node_modules-xlsx.js`，Pages 把 `..` 当路径穿越，回退到 `index.html`。
- **修法**：构建后统一改名（去掉 `..-node_modules-` 前缀并清洗非法字符），同时改写所有 JS/HTML 里的引用为**绝对路径** `/assets/xxx.js`。相对路径在 hash 路由下会以文档 URL 为基准解析，同样会 404。

### 6. 部署后老用户白屏 / 某些页面打不开

- **原因**：Pages 只保留最新部署的静态资源，旧 hash 的文件已不存在；而用户手上还是旧 `index.html`（浏览器缓存或 SW 缓存），引用的 chunk 变成 404。
- **修法**：`index.html` 一律 `Cache-Control: no-cache`；Service Worker **只缓存带 hash 的 `/assets/*`**，不缓存 HTML 导航。若确实要做离线兜底，必须同时保证「缓存 HTML 时把首屏依赖一起缓存」，否则宁可让导航走网络。
- **排查**：线上 HTML 里的资源名是否等于新部署的文件名；404 的 chunk 名是否只存在于旧版本。

### 7. 静态目录在 `writeBundle` 阶段还没拷贝

- **症状**：构建插件里判断 `dist/static/logo.png` 存在，结果永远是 false；注入的预加载标签莫名消失。
- **原因**：uni-app / Vite 的 `publicDir`/`static` 拷贝发生在 `writeBundle` 之后。
- **修法**：所有「依赖最终产物目录内容」的注入逻辑放到 `closeBundle`，用 `configResolved` 里拿到的 `build.outDir` 定位目录。注意 `writeBundle` 是并行钩子，多个插件同时改 `index.html` 只有同步 FS 调用才安全。

---

## 三、uni-app H5

### 8. 固定页脚在非 tab 页悬空 50px

- **症状**：`bottom: var(--window-bottom)` 的页脚在登录页下方留一条空白。
- **原因**：H5 下 `--window-bottom` 在**所有页面**都返回 tabBar 高度，不只是 tab 页。
- **修法**：按路由判断——只有 tabBar 里的页面才让出 `--window-bottom`；非 tab 页用 `bottom: 0`。同时放一个等高占位块，避免页面最后一行被固定页脚遮住。

### 9. H5 里没有 `getCurrentPages()`

- **修法**：`#ifdef H5` 下用 `location.hash` 解析当前路由，其余端走页面栈；两条路径都要 `try/catch`，取不到就返回保守值。

### 10. 动态 import 在 H5 下解析到站点根目录

- **原因**：uni-app H5 用 hash 路由，文档 URL 恒为 `https://host/`，rollup 默认的相对路径以文档为基准。
- **修法**：`base: "/"` 固定绝对路径；构建后把动态 import 改写为 `/assets/xxx.js`。

### 11. 页面样式被拆成独立 CSS，首屏多一跳

- **现象**：`index.html` 只引主包 CSS，页面 CSS 要等主包执行完才注入。
- **修法**：构建后把首屏页面的 CSS 以 `<link rel="stylesheet">` 直接写进 `index.html`，chunk 用 `modulepreload` 提前拉（见 `performance.md`）。

---

## 四、AI / 第三方 API 兼容性

### 12. 某个模型报「不支持 temperature」

- **原因**：推理型模型（kimi-k3 系列、o 系列）拒绝采样参数。
- **修法**：从 400 响应正文里点名不支持的参数，按白名单（`temperature`/`top_p`/`presence_penalty`/`frequency_penalty`/`max_tokens`…）逐个剔除后重试；最多重试 3 次，且所有 attempt 共用同一个 deadline，避免重试把总时长拖爆。返回体带上 `dropped[]`，前端提示「该模型不支持 temperature，已自动省略」。

### 13. `max_tokens` 与 `max_completion_tokens` 二选一

- **修法**：先按模型名/报错判断该用哪个，400 报「unknown parameter」时换另一个重试，不要两个都发。

### 14. 返回 200 但正文为空

- **可能原因**：① 思考型模型把预算全花在 reasoning 上（`finish_reason=length`）→ 把预算从 2048 提到 8192 再试一次；② realtime / audio / omni 这类流式模型不支持一次性文本输出 → 按模型名提前识别并给出明确提示，不要重试。

### 15. 余额不足被误判成鉴权失败

- **修法**：`402` / quota 关键字（含部分 `403`）要在「无效 key」判定**之前**判断，否则会给用户「密钥错误」的错误引导。

### 16. 服务端代理任意 baseUrl 的 SSRF 风险

- **修法**：只允许 https；解析后拒绝私网/回环/链路本地地址；`fetch` 用 `redirect: "manual"` 禁止跟随跳转；设置超时。

---

## 五、测试与工具链

### 17. e2e 假通过：带着登录态访问登录页

- **症状**：断言「登录页显示正常」永远通过，实际是因为被重定向到了首页。
- **修法**：测登录页必须用**全新未登录 context**；断言里校验 URL/可见文本，而不只是「没报错」。

### 18. `addInitScript` 每次导航都执行，把刚改的偏好抹掉

- **修法**：只在首次 `goto` 前注入；需要跨用例保留状态时改用 `context.addCookies` / 直接在页面里操作存储。

### 19. 只改 hash 不触发页面重载

- **修法**：H5 下切换 uni 页面时给 URL 加 `?t=Date.now()`，强制走一次真实导航。

### 20. `sleep` 等渲染 → 随机失败

- **修法**：一律 `waitForFunction` / `expect.poll` 等**状态**，不等时间。uni 的 input 需要先 `locator("input")` 再 `keyboard.type`，输入后等一帧（约 150~200ms）再点提交。

### 21. node 版本不对导致段错误

- **症状**：`node -v` 直接 `Segmentation fault`，或构建工具随机崩。
- **修法**：切到可用版本（如 `export PATH=/d/NVM/nodejs:$PATH` 使用 node 20），并在文档里写死这个前置条件。

### 22. 沙箱里的 `rm` 被包装后崩掉

- **症状**：`rm -f dir/*.js` 报 `Segmentation fault`，提示来自 `safe-delete-bulk-guard-check.sh`。
- **修法**：改用 `python -c "import glob,os; [os.remove(p) for p in glob.glob(...)]"`，或逐个文件删除。不要为此加 `--force` 或绕过安全策略。
