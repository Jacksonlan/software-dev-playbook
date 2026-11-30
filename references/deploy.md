# 发布与部署

## 原则

1. **先发预览，再上生产。** 预览环境与生产同一条构建链路，能提前暴露产物、路径、缓存问题；回归脚本在预览上跑绿了再切生产。
2. **产物目录必须完整。** 构建工具只生成前端文件，`_headers`、`_routes.json`、`sw.js` 这类平台配置和根级文件要单独复制，漏了不会报错，只会静默失效（缓存策略、SW、路由全部退化）。
3. **一次部署只对应一个可回滚的状态。** 部署前确认工作区干净、构建可复现；部署后记录版本与验证结果。
4. **部署后必须复验。** 线上环境与本地在 CDN 缓存、压缩、路由回退上都可能不同。

---

## 通用流程

```
1. 构建        → 产物目录（含 index.html + assets/ + 静态资源）
2. 清理旧产物  → 只删 assets 里的旧文件，保留平台配置文件
3. 同步        → 复制产物 + 平台配置到部署目录
4. 发预览      → 独立分支/预览 URL
5. 预览回归    → e2e 全量 + 手工关键路径
6. 切生产      → 主分支
7. 线上复验    → 资源名已更新、关键请求 200、控制台无报错
```

---

## Cloudflare Pages（自题项目实际用法）

### 前置条件（写死在文档里，否则换机器必崩）

- Node 20：`export PATH=/d/NVM/nodejs:$PATH`（系统默认的 node 22 会段错误）
- wrangler 3.114.x（缓存在 npx 目录；4.x 对新版 Pages 配置有时不兼容）
- API Token 文件：`~/.exb_cf_token`

### 命令

```bash
# 1) 构建
cd app && npm run build:h5          # 产物：app/dist/build/h5

# 2) 同步（不要用 rm 通配，见 pitfalls #22）
cd .. && python -c "
import glob, os
[os.remove(p) for p in glob.glob('worker/public/assets/*.js') + glob.glob('worker/public/assets/*.css')]
"
cp -r app/dist/build/h5/. worker/public/
cp worker/_routes.json worker/public/_routes.json
cp worker/_headers     worker/public/_headers
cp worker/sw.js        worker/public/sw.js

# 3) 发预览分支
cd worker && export CLOUDFLARE_API_TOKEN=$(cat ~/.exb_cf_token)
node <npx-cache>/wrangler/bin/wrangler.js pages deploy \
  --project-name exercisebank-page --branch perf-check --commit-dirty=true
# → https://<hash>.exercisebank-page.pages.dev ，并有 <branch>.exercisebank-page.pages.dev 别名

# 4) 预览回归
node scripts/e2e-auth.mjs https://perf-check.exercisebank-page.pages.dev

# 5) 切生产
node <wrangler> pages deploy --project-name exercisebank-page --branch main --commit-dirty=true
```

### 部署后复验（3 条命令）

```bash
# a) 线上 HTML 引用的资源名是否已更新（对比本地 dist 的文件名）
curl -s https://<site>/ | grep -o 'assets/[A-Za-z0-9_.-]*\.\(js\|css\)' | sort -u

# b) 关键资源 200
for f in / /sw.js /assets/<main>.js /static/logo-32.png; do
  curl -s -o /dev/null -w "$f %{http_code}\n" "https://<site>$f"
done

# c) 单页/深链刷新不 404（hash 路由则检查 / 返回 HTML）
```

### 缓存与版本

- 带 hash 的 `/assets/*`：`public, max-age=31536000, immutable`
- `index.html` 与 `/`：`no-cache, must-revalidate`（绝不长缓存，否则用户卡旧版本）
- `/api/*`：`no-store`
- Service Worker 的缓存名带版本号（如 `exb-assets-v3`），`activate` 时清掉旧缓存；**升级 SW 逻辑或要强制换静态图时，必须改版本号**，否则老客户端永远命中旧内容。

### 回滚

```bash
npx wrangler pages deployment list --project-name <project>
# 在 Dashboard 里把上一个 Deployment 设为 Production，
# 或回到上一个 commit 重新构建部署（推荐，保证产物与源码一致）
```

---

## 其他平台对照

| 平台 | 预览 | 生产 | 备注 |
|---|---|---|---|
| Vercel | 每个 PR 自动 Preview | `vercel --prod` | 环境变量分 Environment 管理 |
| Netlify | Deploy Preview | `netlify deploy --prod` | `_headers`/`_redirects` 同理要随产物走 |
| 自建 Nginx | 目录 + 软链 | 软链切换 | 静态资源必须 immutable，HTML 必须 no-cache |

不管哪个平台，**「发布产物里到底有什么」永远要自己确认一遍**：`find <dir> -maxdepth 1 -type f` 看一眼根级文件是否齐全。
