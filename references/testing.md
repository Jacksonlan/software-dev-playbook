# 回归测试与验收

## 为什么每个闭环都要有脚本

「我手动点了一下，是好的」有三个问题：不能重复、不能证明边界、下次改别的功能时不会自动发现问题。e2e 脚本的真正价值不是替代手工，而是**把「什么样算好」固化成代码**，让后续每次改动都能立刻知道有没有踩坏。

判断标准：故意改坏一处，脚本必须变红。一直绿但功能是坏的脚本，比没有脚本更危险。

---

## 脚本骨架

命名 `scripts/e2e-<功能>.mjs`，可独立运行：`node scripts/e2e-x.mjs [baseUrl]`。

```js
import { chromium } from "playwright";

const BASE = process.argv[2] || "http://127.0.0.1:8788";
let failed = 0;
const check = (cond, label, extra = "") => {
  if (cond) console.log(`✓ ${label}`);
  else { failed++; console.error(`✗ ${label}${extra ? "\n   " + extra : ""}`); }
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 420, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

// 慢链路上必须有重试，否则网络抖动会被误判成功能故障
async function goto(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 }); return true; }
    catch { await page.waitForTimeout(1500); }
  }
  return false;
}

// …用例…

check(errors.length === 0, "控制台无报错", errors.join("\n"));
await browser.close();
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
```

要点：
- **退出码**必须反映结果，否则 CI/批处理里看不出来。
- 每条断言打印 `✓/✗` 和上下文（实际值、截图路径），失败时不靠猜。
- 网络慢的环境加 `goto` 重试，但**不要在断言里加重试**——那会掩盖真实问题。

---

## 四层断言，别只断第一层

| 层 | 断言什么 | 例子 |
|---|---|---|
| 页面可见 | 文本、数量、样式位置 | 「页脚贴视口底部」用 `boundingBox().y + height ≈ viewport.height` |
| 网络 | 请求发生了、状态码、响应体字段 | `page.on("response")` 里断言 `/api/banks` 返回 200 且 `items.length > 0` |
| 存储 | 本地缓存/登录态被正确清理 | `localStorage.getItem("token") === null` |
| 控制台 | 无 error、无未捕获 Promise | `pageerror` + `console.error` |

只断言「页面没崩」是最弱的测试，等于什么都没测。

---

## 防假通过清单

1. **登录态隔离**：测登录页用全新 context；测已登录流程单独建 context 注入 token。带 token 访问登录页会被重定向，断言「看到登录表单」会莫名其妙通过或失败。
2. **断言可见文本 + URL**，不只断言元素存在（隐藏元素也能「存在」）。
3. **异步等待等状态**：`waitForFunction(() => !document.getElementById("boot-skeleton"))`；不要 `sleep(3000)`。
4. **测试数据唯一**：题库/用户命名带时间戳（`E2E-导入-1732...`），避免与真实数据互相干扰；用例结束删掉。
5. **区分「空数据」与「加载失败」**：两者在页面上都可能是「没有内容」，必须分别断言。
6. **断言资源真的加载成功**：图片用 `img.naturalWidth > 0`，脚本用 response status 200，避免破图/404 却「页面正常」。
7. **验证破坏性操作真的生效**：删除后刷新，数量必须变化；不能只看 toast。

---

## 手工必测清单（脚本之外的补充）

- 首次进入（冷启动、无缓存）与二次进入（有缓存）
- 刷新页面（H5 会重建内存态）
- 从子页面返回上一页（`onShow` 是否重复请求/重复弹窗）
- 弱网 / 断网（是否有重试入口，而不是永久「加载中…」）
- 空态（0 题库、0 试卷、0 题）
- 超量（100+ 条列表滚动、批量操作上限）
- 移动端视口（375 宽）与横屏、超长文本换行

---

## 回归组合

改动越小，跑的脚本越少；但**跨层改动必须跑全量**。

示例（自题项目）：

| 脚本 | 覆盖 |
|---|---|
| `e2e-auth.mjs` | 注册/登录/刷新恢复/过期跳转/退出/未登录拦截 |
| `e2e-footer.mjs` | 页脚位置、遮挡、滚动固定、占位块 |
| `e2e-practice-browser.mjs` | 练习主流程、判分、结果页 |
| `e2e-reading-layout.mjs` | 阅读题版式、解析按需加载 |
| `e2e-banks-delete.mjs` / `e2e-papers-delete.mjs` | 单删/批删、题量联动、缓存清理 |
| `e2e-import.mjs` | 导入向导全流程 |
| `e2e-ai-groups.mjs` / `e2e-ai-regenerate.mjs` | AI 配置组、单模型测试、重新生成 |
| `e2e-logo.mjs` | 品牌名、图标加载、构建产物完整 |
| `test-ai-params.mjs` / `test-jwt.mjs` | 纯逻辑单测（参数瘦身、JWT 解析） |

建议在 README 里维护这张表，新增脚本就补一行。

---

## 性能回归

功能测试不管字节数，性能问题会悄悄回来。至少保留一条：

```bash
node scripts/first-screen-audit.mjs https://your-site.example.com
```

把它当成「预算检查」：超过阈值（见 `performance.md`）就当作失败，和功能回归一起跑。
