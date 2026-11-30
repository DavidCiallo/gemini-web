---
name: gemini-web
description: 把免费网页版 Gemini 当成本机的一个「文字工人」：用真实 Chrome（CDP）+ 一次性人工登录的专用 profile 打开 gemini.google.com，脚本把文字塞进输入框、等回答、取正文；`--ask` 单问，`--file` 把单个文件交给它审（默认审「废话注释」和「过度解释的界面文案」），`--serve` 时对外开一个 OpenAI 兼容接口（127.0.0.1:8095），于是在 dsh 里能挂成 provider `gweb` / model `gemini-web`，workflow 里直接当子代理批量调用。当用户提到网页版 Gemini、免费 Gemini、gemini-web、gweb、gemini.google.com、用 Gemini 批量跑文本任务、让 Gemini 审代码/审注释/审界面文案时使用。
---

# 网页版 Gemini 当文字工人

`scripts/gemini_web.mjs` 一条命令四件事：`--login` 人工登录一次、`--ask` 单问、`--file` 审单个文件、`--serve` 开成 OpenAI 兼容服务；所有模式都能加 `--headless`。
Chrome 用专用 profile `C:\Users\David\.zcode\chrome-gemini`，登录态存在磁盘上，之后一直复用；脚本拉起的 Chrome 不会自己关，下次直接连。

## 0. 前提（踩过/已知的坑）

| 事项 | 结论 |
|---|---|
| 登录 | **只能人工**。`--login` 打开窗口，你在里面登 Google；脚本等页面就绪就退出。别把密码写进脚本。 |
| 登录判据 | 页面上的 `a[href*="ServiceLogin"]` 消失才算登录。**访客模式也有输入框**，只看输入框会误判成已登录。 |
| 无头 | `--headless`（`--headless=new`）**实测可用**：读已登录 profile、提问、取回答、审文件都正常。但登录必须先在 headed 下做一次；同一个 profile 同时只能有一个 Chrome，无头要等 headed 实例关掉。 |
| 能力边界 | **只有文本进出**。没有工具调用、不能读文件、不能跑命令。要它输出 JSON 就在 prompt 里说清楚格式，然后自己 parse。 |
| 并发 | 只有一个标签页，所有请求**串行排队**。同时发 4 个 → 依次跑 4 次。 |
| 会话 | 每次请求都是新会话，整段对话被压成一条 prompt（网页版没有 role），多轮 = 每轮重新生成全文。答完脚本会**自动删掉这次会话**（对话操作菜单 → 删除），历史里不留垃圾；删除失败只打日志，不影响拿到的回答。 |
| 免费额度 | 会限流。表现是长时间不回答或页面出现额度提示；脚本超时会打印页面尾部原文，照那个判断。 |
| 合规 | 驱动网页版属于自动化使用 Google 界面，账号风险自负；别拿它跑高频批量。 |
| 本体模型 | 用网页版当前选中的模型（默认 Auto），脚本不切模型。 |

## 1. 首次登录

```bash
node C:/Users/David/.agents/skills/gemini-web/scripts/gemini_web.mjs --login
```

窗口里登录 Google 后命令自己结束（最多等 10 分钟）。profile 目录别删，删了要重新登。

## 2. 单问一句

```bash
node C:/Users/David/.agents/skills/gemini-web/scripts/gemini_web.mjs --ask "把这段话压成三条要点：..."
```

- 回答打到 stdout，日志打到 stderr。
- `--timeout 300000` 改等回答的上限（毫秒，默认 240000）。
- 也可以用 stdin：`echo "问题" | node .../gemini_web.mjs`。

## 3. 审单个文件里的文字

```bash
node C:/Users/David/.agents/skills/gemini-web/scripts/gemini_web.mjs --file src/Some.tsx
```

不写 `--ask` 就走内置审稿提示。它审的是**给人看的文字**——注释、提示语、错误信息、界面文案、文档段落——不是代码：逻辑不用解释，实现好坏不评价。挑四类：废话与自我叙述、过度解释、语气（自我表扬/居高临下）、文字和旁边代码对不上。输出「位置 → 问题 → 具体要求改成什么」，最多 8 条。

自己换方向：

```bash
node .../gemini_web.mjs --file src/Some.tsx --ask "只看 TSX 里的中文提示语，指出比功能还长的那些"
```

- 一次只送一个文件；整份内容进同一条 prompt，文件越大越慢，也更容易撞限流。
- 它给的位置**不可全信**，照原文片段回去核对再改。
- 读文件自动识别 BOM / UTF-16LE / UTF-16BE。**PowerShell 用 `>` 或 `Out-File` 重定向出来的文本默认是 UTF-16LE**，这类文件以前会被当成 UTF-8 读出满屏乱码，现在能正常读；真再遇到乱码，把文件留着看头几个字节（`ff fe` 是 UTF-16LE）。

## 4. 起服务

接口固定 `model=neon`：请求里带什么 model 都被忽略，`/v1/models` 也只报 `neon`。严格串行——上一个回答没结束，后面的请求排队等，日志会打「排队中：前面还有 N 个回答没结束」。答完自动删会话，无鉴权。

### 4.1 本机

**必须脱离会话启动**——前台跑、或用后台任务启动，都会把调用方一直挂住：

```powershell
Start-Process -FilePath "node" -ArgumentList "C:\Users\David\.agents\skills\gemini-web\scripts\gemini_web.mjs","--serve","--port","8095" -WindowStyle Hidden
```

起来后自检 `http://127.0.0.1:8095/v1/models` 返回 `neon` 就对了。要停就杀掉监听那个端口的 node 进程。

### 4.2 Docker

```bash
cd C:/Users/David/.agents/skills/gemini-web
docker compose up -d --build
```

- `8095` 是 OpenAI 兼容接口，`6080` 是 noVNC 登录入口。
- **登录**：浏览器开 `http://服务器:6080/vnc.html`（noVNC 默认界面），里面就是容器里的 Chromium，点着登录 Google 一次；登录态落在 `gemini-profile` 卷的 `/data/profile` 上，之后一直复用。掉登录就再从 6080 进一次。
- 镜像里没有密码保护也没有端口收敛，别把 6080 长期摊在公网上。
- 容器里 Chromium 需要 `--no-sandbox --disable-dev-shm-usage`，这两个由 `CHROME_EXTRA_FLAGS` 传；配置文件里都已经写好。
- 这台开发机没装 Docker，镜像没在本地 build 过；镜像内的 Google 登录能不能过校验也没验过。

### 4.3 挂成 dsh provider

在 `C:\Users\David\.dsh\profiles\web\cordis.patch.yml` 的 `llm-pi-ai` 的 `providers` 里加一条（已加好 `gweb`）：

```yaml
      gweb:
        displayName: Gemini Web (free)
        api: openai-completions
        baseURL: http://127.0.0.1:8095/v1
        headers:
          Authorization: Bearer local
        models:
          - id: neon
            name: neon
            contextWindow: 128000
            maxTokens: 8192
```

改完要**重载 profile**（重启 dsh web）才生效。生效后在 workflow 脚本里：

```js
const results = await pipeline(items, (item) =>
  agent(`把下面这段压成 100 字以内的中文摘要，只输出摘要：\n\n${item.text}`, {
    provider: 'gweb',
    model: 'neon',
  })
)
```

因为子代理也会带工具目录进去，而这个假 provider 不会真的发 tool call，所以：**只给它自包含的纯文本任务**（摘要、改写、翻译、抽取、分类、审稿意见），不要让它去读文件或改代码。走 `pipeline` 时每个 item 是一次独立会话，互不串上下文。

## 5. 页面结构（改版先看这里）

脚本里所有注入页面的函数集中在 `pgEditor` / `pgState` / `pgSnapshot`，选择器只在这三处：

| 用途 | 定位 |
|---|---|
| 输入框 | `rich-textarea div[contenteditable="true"]`，兜底 `div[contenteditable="true"]` |
| 登录链接 | `a[href*="ServiceLogin"]`，存在 = 没登录 |
| 发送按钮 | `button[aria-label*="Send" i]` / `button[aria-label*="发送"]`，兜底 `button.send-button`；都没有就按 Enter |
| 回答 | `model-response` 节点列表，取最后一个；正文取其中的 `message-content` |
| 生成中 | `button[aria-label*="Stop" i]` 存在；正文连续两次不变且不在生成中才算答完 |
| 删会话 | `button[aria-label*="对话操作菜单"]` → 菜单里文本是「删除」的项 → 有确认框就点框里的「删除」 |

## 6. 约定：给人看的描述性文本先过它

成段的、会被别人读到的文字——回复正文、commit message、界面文案、错误提示、邮件——先让 Gemini 挑一遍再发：

```bash
node .../gemini_web.mjs --headless --ask "挑这段中文的废话、自我叙述、过度解释，只列要改的地方，不要夸奖：<正文>"
```

改自己认可的那些；不认可的，回一句为什么不改。跳过的情形：一两句话的答复、纯代码和路径、以及服务不可用时（这时要在回复里明说没过，别假装审过）。

## 7. 故障排查

| 现象 | 处理 |
|---|---|
| `Gemini 没登录（页面上还有 Sign in）` | 跑 `--login` 重新登；profile 被删/过期也会这样。 |
| `没能把文字塞进 Gemini 输入框` | 输入框选择器改版了，按上表更新 `pgEditor`。 |
| `点了发送但 Gemini 没反应` | 发送按钮选择器改版，或额度用尽（页面会有提示，截图看一眼）。 |
| `等回答超时。页面尾部：…` | 看尾部文字：限流提示 / 需要人机验证 / 回答太长。必要时 `--timeout` 加大。 |
| 无头启动不了 / 起来又被踢 | 同一个 profile 还有 headed Chrome 在跑，把 `chrome-gemini` 那批进程关掉再试。 |
| 日志说「会话清理跳过：…」 | 删除入口改版，按上表更新 `pgOpenDelete` / `pgClickDelete`；回答仍然有效，只是历史里留了一条。 |
| 服务起来了但 dsh 报连接失败 | 服务没在 `127.0.0.1:8095` 上跑（`--serve` 的进程退出/端口被占），先 `curl http://127.0.0.1:8095/v1/models` 验证。 |
