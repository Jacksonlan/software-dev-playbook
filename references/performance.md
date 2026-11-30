# 性能与首屏预算

## 先取证，再动手

用户说「慢」时，先拿到四组数字，否则改的都是猜测：

1. **首屏传输字节**（按资源类型分：document / script / stylesheet / image / font）
2. **请求数**，以及是否存在串行链（A 下载完才知道要下 B）
3. **首屏可见时间**（骨架屏消失 / 首个有意义内容）
4. **首屏后的接口耗时**（TTFB 与总时长分开看）

一条命令拿到 1~3：

```bash
node scripts/first-screen-audit.mjs https://your-site.example.com
```

> 注意测量环境。本机若走 HTTP 代理，命令行与 Playwright 的绝对值会显著差于真实浏览器。**优先比字节数和请求数**（稳定、可复现），时间只作参考；跨版本对比务必用同一环境。

---

## 预算表（进首屏的资源）

| 资源 | 预算（未压缩） | 说明 |
|---|---|---|
| HTML | ≤ 15KB | 含内联骨架屏；不要内联大段 JSON |
| CSS | ≤ 40KB（≈10KB br） | 单个 UI 框架的完整样式通常就 18~25KB |
| JS（首屏必需） | ≤ 350KB（≈120KB br） | 超过说明把不该进首屏的东西打进来了 |
| 单张图片 | ≤ 60KB | **尺寸不超过显示尺寸的 3 倍** |
| 首屏图片合计 | ≤ 100KB | 图标类应该只有几 KB |
| 首屏请求数 | ≤ 20 | 超过通常是拆得太碎或预取了不需要的东西 |
| chunk 链式加载 | ≤ 2 跳 | 每多一跳就是多一个 RTT |

超标即视为 bug。新增任何资源前先问：它必须出现在第一屏吗？

---

## 五个杠杆（按性价比排序）

### 1. 图片按实际显示尺寸出图（最高性价比）

最常见的回归：设计/生成工具产出的 1024×1024 原图直接放进页面，而页面上只显示 28~48px。一张 780KB 的图能让首屏多花十几秒。

做法：
- 按「显示尺寸 × 3（高 DPR）」导出：显示 48px → 144~160px 足够；
- 页面只引小图；原尺寸图仅留给应用图标 / 商店素材，并在注释里写清「页面禁止引用」；
- favicon 用 32px，`apple-touch-icon` 才用 180~192px；
- 统一放到 `static/`，文件名带上尺寸（`logo-160.png`），避免下次又被随手引错。

> 一条 780KB → 30KB 的替换，抵得上后面所有优化的总和。

### 2. 预加载，消掉「解析完才知道要下什么」的跳数

SPA 的页面 chunk 是运行时才知道的：主包下载 → 执行 → 才发起页面 chunk 请求。高 RTT 链路上这一跳就是几秒。

构建后往 `index.html` 注入（文件名带 hash，只能在构建产物写完后从磁盘读）：

```html
<link rel="modulepreload" href="/assets/pages-index-index.<hash>.js" />
<link rel="modulepreload" href="/assets/AppFooter.<hash>.js" />
<link rel="stylesheet" href="/assets/index-<hash>.css" />
<link rel="preload" as="image" href="/static/logo-160.png" />
```

- `modulepreload` 幂等，后续 `import` 同一 URL 直接命中，不会重复下载；
- 首屏页面 CSS 直接用 `<link rel="stylesheet">`（本来就是阻塞渲染必需的，不如并行下载）；
- 别预加载「可能需要」的页面（如弹窗、导入页），浪费带宽还会拖慢真正的首屏；
- 例外：未登录用户流程会立刻跳登录页，登录页 chunk 只有几 KB，值得一起预加载。

### 3. 拆包，让框架层长期缓存

把 Vue/React 运行时、路由、状态库拆成独立 chunk：

```js
manualChunks(id) {
  if (/[\\/]node_modules[\\/](@vue|vue|vue-router|pinia|react|react-dom)[\\/]/.test(id)) {
    return "vendor-framework";
  }
}
```

- 首屏字节不变（甚至 +2~3KB 的 chunk 边界开销），但**业务代码改动不再让用户重下运行时**；
- 实测：入口 261KB → 157KB + 105KB，br 后 53KB + 41KB；
- 拆完必须跑一次回归，确认动态 import 与初始化顺序没被破坏。

### 4. 缓存头 + 内容 hash

| 资源 | 头 |
|---|---|
| `/assets/*`（带 hash） | `public, max-age=31536000, immutable` |
| `index.html`、`/` | `no-cache, must-revalidate` |
| `/static/*`（不带 hash） | `public, max-age=86400` |
| `/api/*` | `no-store` |

默认的 `max-age=0, must-revalidate` 意味着每个资源都要多一个 RTT 去验证，在慢链路上非常贵。

### 5. Service Worker（只做加速，不做功能依赖）

- 只缓存 `/assets/*` 与 `/static/*`；**不要缓存 HTML 导航**，否则部署后旧 HTML 引用已删除的 chunk 会 404；
- 注册放在 `load` 之后，避免和首屏抢带宽；`install` 阶段不要主动预取全部资源（曾经试过，反而更慢）；
- 升级时改缓存版本号，`activate` 清旧缓存。

---

## 其他容易忽略的点

- **骨架屏检测频率**：`setInterval(clear, 400)` 会让首屏内容「已经好了但骨架还在」最多 400ms；降到 100~150ms 更跟手，但要保证检测函数本身轻量。
- **接口聚合**：首屏多个独立接口合成一个 `/api/home`，服务端内部 `Promise.all`，客户端只承担一次网络波动。
- **本地缓存先渲染**：stale-while-revalidate，先用上次数据铺页面，再静默刷新，避免每次进页面都看「加载中」。
- **阻塞主线程的操作**：大 JSON 解析、指纹计算、Excel 解析都要放到用户操作之后按需加载（动态 import），不要进首屏包。

---

## 反模式清单

| 反模式 | 后果 |
|---|---|
| 首屏引 1024 原图 | 多下几百 KB~1MB |
| 全量引入图标库 / 组件库 | 首屏包膨胀 100KB+ |
| 首屏预取所有页面 chunk | 抢占带宽，首屏更慢 |
| 把 Excel/PDF 解析库打进主包 | 主包 +250KB 以上，且首屏根本用不到 |
| SW 缓存 HTML | 部署后白屏 / chunk 404 |
| `max-age=0` 给带 hash 的资源 | 每个资源多一个 RTT |
| 用 `sleep` 判断「加载完了」 | 慢网下必然失败 |
| 只优化时间不统计字节 | 数据噪声大，无法判断是否真的变好 |

---

## 一次完整优化的记录模板

```
现象：首屏 10s+，用户反馈「变慢」
取证：首屏 1.1MB / 13 请求 / 其中 logo.png 780KB、favicon 41KB（前一天新增）
改动：① 图片 780KB→30KB、favicon→2.2KB ② modulepreload 首屏 chunk ③ 框架层拆包
结果：首屏 1.1MB→350KB，本地首屏可见 365ms，线上回归全绿
遗留：pages.dev 大陆首字节 5~10s，需自定义域名，代码层无解
```

记录「遗留」比记录「成果」更重要——它决定了下一个会话不会重复排查同一件事。
