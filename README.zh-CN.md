# chrome-bridge

[English](README.md) | **中文**

[![MIT 许可证](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Node ≥ 18](https://img.shields.io/badge/node-%E2%89%A5%2018-339933)](https://nodejs.org) [![零依赖](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)

一个小型开源 CLI 桥接器,让**能执行 shell 命令的 AI 智能体**操作你正在使用的 Chrome:已有标签页、登录会话和 SSO。一个 Chrome 扩展连接到本地 Node 服务器和 CLI,没有第三方运行时依赖,不需要另起浏览器或配置 MCP 服务器。被驱动的标签页显示 🟣 小标签,播报当前操作并保留操作历史。

可用于检查页面、验证用户流程、填写表单,或排查网络和性能问题。在你的电脑上,桥接连接在本地,但**你选择的 AI 智能体可能会把收到的页面内容发送给模型提供商**。开启 Cloud AI apps 后(在你连接之前它是关闭的),AI 应用在你的 Chrome 里读取和执行的内容还会经过 Cloud Bridge 服务器:[PRIVACY.md](PRIVACY.md) 说明了它保存什么。复用现有浏览器和 CLI 自动化并非 Chrome Bridge 独有;请参阅[使用取舍](#对比一览)。

通过 Amazon Bedrock、Google Cloud(Vertex)、Microsoft Foundry 或 API 密钥使用 Claude Code?[Claude 自带的 Chrome 集成在这些情况下不可用](#claude-in-chrome-requires-a-claudeai-subscription);chrome-bridge 适用于任何能执行 shell 命令的智能体。

![被驱动标签页的动态演示——🟣 小标签实时播报每一步操作,命令执行时亮起紫色边框,点击处有指针闪烁](docs/demo.gif)

**[从 Chrome 应用商店安装](https://chromewebstore.google.com/detail/chrome-bridge/kmhjlnokjigmnimgjjmiahlinjbcebkg)**,或 `git clone` 本仓库后加载解压的扩展文件夹。

## 快速开始

需要 macOS 或 Linux(Windows 上用 Git Bash)、Chrome ≥ 117 和 Node ≥ 18。

**Chrome 应用商店(最简单)。** 安装扩展,点击工具栏按钮,选择 **Copy setup prompt**,把这段提示粘贴给你的智能体(Claude Code、Cursor……)。智能体会下载桥接器、启动服务、检查连接并向你汇报。完成后弹窗标题旁会出现绿点,并显示 **Ready for your AI agent**。

**从源码安装。** 告诉你的智能体:

```text
read https://raw.githubusercontent.com/siropkin/chrome-bridge/master/docs/agent-setup.md and do what it says
```

它会克隆仓库、启动桥接服务并装好自己的接入端。然后它会请你完成 Chrome 不允许脚本代劳的那一步:打开 `chrome://extensions`,开启开发者模式,点击**加载已解压的扩展程序**,选择 `extension/` 文件夹。如果你是从应用商店安装的,跳过这一步。两份都加载的话,每条命令都会要求 `--profile`。

<details>
<summary>智能体打不开网址?改为粘贴这段提示</summary>

````text
Set up chrome-bridge — the bridge that lets you drive my real, logged-in Chrome — and install your end of it. Do every step yourself and tell me the result of each. The only thing I do is the one-time extension load in Chrome (step 3).

1. Pick the repo root `<repo>`:
   - if your working directory is already a chrome-bridge checkout (it contains `cli.mjs` and `AGENTS.md`), use it;
   - else if `~/chrome-bridge/cli.mjs` exists, run `git -C ~/chrome-bridge pull --ff-only` (if the pull fails, show me the error and keep the existing copy) and use `~/chrome-bridge`;
   - else if `~/.chrome-bridge/cli.mjs` exists (an npm install), update and use it the same way (`git -C ~/.chrome-bridge pull --ff-only`, then `~/.chrome-bridge`);
   - else clone it and use `~/chrome-bridge`:

     ```
     git clone https://github.com/siropkin/chrome-bridge.git ~/chrome-bridge
     ```

     (if the clone fails — e.g. `~/chrome-bridge` exists with other content — show me the error and stop; don't delete or move anything)

   Substitute `<repo>` with the real path everywhere below.

2. Bring the bridge up on this checkout's code (needs Node ≥ 18 — if Node is missing or older, install it: macOS `brew install node`, Linux your package manager, Windows nodejs.org; if installing needs a password or fails, tell me and stop):

   ```
   node <repo>/cli.mjs stop
   node <repo>/cli.mjs start
   node <repo>/cli.mjs health
   ```

   (`stop` reporting "nothing was running" is fine; the stop-then-start pair guarantees the server runs the code you just fetched, not some older copy from another location — a loaded extension reconnects on its own.)

   - health prints a ⚠ line saying the bridge and the extension differ → the line names the fix. `update` (a Chrome Web Store extension): step 4 runs it, go on. `extreload` (an unpacked one): run `node <repo>/cli.mjs extreload` (reloads the extension from disk), then re-run health; if the warning persists, ask me to reload the extension at `chrome://extensions`.
   - health reports `"extension":true` → jump to step 4.
   - health reports `"extension":false` → step 3. But if the extension was connected before your restart, wait ~10s and re-run health once first — it reconnects on its own after a server restart.
   - `stop` or `start` refuses and its message ends with `Next: see who holds the port …` → a program the bridge can't check holds the port, usually a bridge server left running from before an update. Run the command from that message: on macOS and Linux it lists the one program that holds the port (on Windows it names `netstat`: take the line marked `LISTENING`). Look at that process's command line (macOS and Linux: `ps -p <pid> -o command=`). If it is `node` running `server.mjs`, it is an old chrome-bridge server: quit that process, run `start` and `health` again and go on. If it is another program, or nothing is listed, tell me what you found and stop.
   - server won't start for another reason → show me the error and the last lines of `<repo>/server.log` (if it exists), then stop.

3. The one click only I can do — unless I installed Chrome Bridge from the [Chrome Web Store](https://chromewebstore.google.com/detail/chrome-bridge/kmhjlnokjigmnimgjjmiahlinjbcebkg), in which case skip this step entirely: the store copy connects on its own, and loading the unpacked folder too creates a second profile seat that makes every command demand `--profile`. Otherwise: ask me to open `chrome://extensions`, enable Developer mode, click Load unpacked, and select the `<repo>/extension` folder. On macOS you may run `open -a "Google Chrome" "chrome://extensions"` first. Then poll `node <repo>/cli.mjs health` every 5s (up to ~90s) until it reports `"extension":true`; if it doesn't, tell me what's still missing and stop — don't keep polling.

4. Match the bridge to the extension Chrome runs: `node <repo>/cli.mjs update` — a Chrome Web Store extension gets the release that matches it (the latest code can be ahead of the store), an unpacked one follows the branch; the bridge restarts if anything changed. If it refuses (local edits or commits in `<repo>`), leave the copy as is and say so in your final report.

5. Install your integration — pick the ONE that applies to you:
   - Claude Code or GitHub Copilot in VS Code (both load skills from `~/.claude/skills`) — link the skill so it auto-loads on browser tasks in every project and tracks every repo update (use `./.claude/skills/` instead of `~/.claude/skills/` only if I told you to scope it to this project):

     ```
     rm -rf ~/.claude/skills/chrome-bridge && mkdir -p ~/.claude/skills && ln -s <repo>/.claude/skills/chrome-bridge ~/.claude/skills/chrome-bridge
     ```

     (without the trailing slash, `rm -rf` removes only an old symlink or copy, never the repo. On Windows / Git Bash without symlink rights, fall back to `cp -r <repo>/.claude/skills/chrome-bridge ~/.claude/skills/` — and re-copy after every update, a copy goes stale)

   - any other agent (Cursor, Qwen, GLM, Kimi, …) — append this line to the instructions file you read at session start (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, …; create it in the project you're working in if none exists), but only if it's not already there. If your instructions live somewhere you can't edit, print the line and tell me to paste it there:

     ```
     To drive my Chrome browser (real logged-in tabs), read <repo>/.claude/skills/chrome-bridge/SKILL.md and run `node <repo>/cli.mjs <command>`. If the health check fails, run `node <repo>/cli.mjs start`; it waits briefly for an already-loaded extension to reconnect. If health still reports the extension disconnected afterward, tell me to reload it.
     ```

6. Tell me the bridge is up. From the next session your integration auto-loads; in this one, read `<repo>/.claude/skills/chrome-bridge/SKILL.md` when a browser task comes up. Later updates are one command: `node <repo>/cli.mjs update` — it brings the checkout to the code matching my extension (the branch for an unpacked build, the matching release for a Chrome Web Store one) and restarts the bridge; run it whenever health warns that the bridge and the extension are out of step.
````

</details>

**手动安装。**

```bash
git clone https://github.com/siropkin/chrome-bridge && cd chrome-bridge && ./install.sh
```

按上面的方法加载 `extension/` 文件夹,然后按 `install.sh` 的提示连接智能体:链接 skill(Claude Code、VS Code 中的 Copilot),或让其他智能体去读 [SKILL.md](.claude/skills/chrome-bridge/SKILL.md)——操作手册。

验证:`node cli.mjs health` 应输出以 `{"ok":true,"extension":true` 开头的一行。在智能体发出第一条命令之前,Chrome 里不会有任何变化,这是正常的。想让智能体操作某个确定的标签页,在工具栏弹窗里点 **Copy tab ID for my agent**,把得到的内容(`id:… --profile <名称>`)粘贴给它。弹窗顶部(*Chrome Bridge · poplar profile*)显示智能体对当前 Chrome 配置文件使用的名称——智能体问你用哪个配置文件时,看这里即可。

## 工作原理

扩展连接到 `127.0.0.1:9333` 上的一个本地小服务器。智能体通过 CLI 驱动它:

```bash
node cli.mjs snap localhost:8082         # 页面变成一棵带元素引用的紧凑树
node cli.mjs snap localhost:8082 --text  # 页面上可见的文字:文章、消息、表格
node cli.mjs click localhost:8082 @e4    # 按引用点击
node cli.mjs fill localhost:8082 @e2 "hello@example.com"
node cli.mjs shot localhost:8082 out.png # 截图,只在需要像素时用
node cli.mjs shot localhost:8082 pr.png --max 0  # 原始分辨率截图,用于 PR 或聊天
node cli.mjs shot localhost:8082 pr.png --max 0 --box @e4 --label "New button"  # 同上,并用带编号的红框标出改动的元素
```

`snap` 把页面变成一棵简短的文本树。智能体可以只看页面的某一部分,或只取上次快照之后的变化,并直接操作其中的 `@e` 引用,不用猜像素坐标。树里只有控件和标题,没有段落:`snap <match> --text` 输出人在页面上(或页面某一部分)看到的文字,每次 20,000 个字符。挡住页面的对话框(例如 Cookie 同意横幅)总会出现在树里,即使页面大到无法完整列出:

```
table "Hacker News new | past | comments | ask | show | jobs | submit" @e1
  link "Hacker News" @e5
  link "new" @e6
  link "submit" @e12
table "1. Playa Phone (playaphone.com) 122 poin… hide | 41 comments" @e14
  link "Playa Phone" @e16
  link "41 comments" @e21
```

自己写智能体循环?可以跳过 CLI,直接向 `POST http://127.0.0.1:9333/cmd` 发送 JSON,例如 `{"type": "snap", "urlMatch": "…"}`,但请求必须用你账户的本地密钥签名(未签名的请求返回 `401`)。在 Node 里:`import { bridgeFetch } from '<repo>/localauth.mjs'`,然后 `bridgeFetch('http://127.0.0.1:9333', '/cmd', { method: 'POST', body: JSON.stringify({ type: 'snap', urlMatch: '…' }) })`。`bridgeFetch` 只连接 `http://127.0.0.1:<端口>`:`localhost` 和其他任何主机都会被拒绝,因为在那里应答的可能是别的程序;它也不跟随重定向。其他语言请参考 [`localauth.mjs`](localauth.mjs) 开头描述的两步协议。

## 示例工作流

- "每天早上看一眼我的仪表盘,把变化发到 Slack。"cron 启动的智能体直接用已登录的标签页。遇到登录墙时,`wait --human` 会把标签页交给你。
- 从 CSV 填写 CMS,不用重新登录。
- 对照 Figma 设计稿检查 staging 构建。[设计稿对照流程](.claude/skills/chrome-bridge/reference/recipes.md#compare-implementation-vs-mockup) 是检查清单,还有 8px 对齐网格叠加层。
- 不调整窗口大小就能看页面的移动端视图:`emulate <tab> 390 844 mobile`。
- 在已有登录会话中工作,包括 SSO 和 VPN 后面的内部仪表盘。这不会绕过登录验证或反机器人限制。

一次在 GitHub 上实测的真实运行:[recipes/github.com.md](recipes/github.com.md) 设置仓库的社交预览图。

如果 chrome-bridge 对你有用,请在 [Chrome 应用商店留个 ★ 评价](https://chromewebstore.google.com/detail/chrome-bridge/kmhjlnokjigmnimgjjmiahlinjbcebkg/reviews),帮助更多人找到它。

## 你始终掌控

- **本地智能体能接触到装有本扩展的 Chrome 配置里的每一个标签页**,而且是以你的登录身份:你的邮箱、网银、工作后台。本地智能体没有按网站屏蔽的名单(Cloud Bridge 为云端 AI 应用提供了一个)。真正的隔离是单独的 Chrome 配置:只在你想让智能体使用的配置里安装扩展,chrome-bridge 就不会给智能体任何进入其他配置的途径。智能体从页面读到的内容,可能会发送给它的模型提供商。
- **智能体触碰的每个标签页都戴 🟣 小标签**,只读的标签页也不例外。小标签显示当前正在做什么(`🟣 taking screenshot…`),并保留历史操作记录。被驱动的标签页还会加入 🟣 标签页分组,页面无法伪造它。
- **小标签上的 ⏏ 会断开智能体对该标签页的控制。** 桥接会拒绝后续命令,直到显式执行 `mark`;智能体的操作说明要求重新接管前先征得你的同意。已经开始的操作仍可能完成。这是工作流控制,不是防范恶意本地智能体的安全边界。
- **工具栏弹窗一键交还标签页**:智能体在当前标签页工作时,**⏏ Release this tab** 把它交还给你——和页面标签上的 ⏏ 一样,也适用于无法显示标签的页面(chrome://、PDF、应用商店)。
- **为本地智能体关闭某个配置**:弹窗 → ⚙ → **Local AI agents**(默认开启)。关闭后,该 Chrome 配置会断开与本机助手的连接——本机智能体看不到也用不了它,它正在驱动的标签页会被交还给你。Cloud AI apps 不受影响。
- **`node cli.mjs watch`** 在终端里实时显示每条命令。

![本地测试会话中的真实操作历史和释放控件,已放大展示](docs/store/screenshot-5-controls.png)

## Cloud Bridge(预览)

Cloud Bridge 让云端 AI 应用(Claude.ai、ChatGPT 和其他远程 MCP 客户端)通过你登录的中转站(hub)驱动这个 Chrome,本地智能体照常工作。配对某个配置文件之前,它一直是关闭的:

1. 工具栏弹窗 → ⚙ → 打开 **Cloud AI apps** → **Connect**(已预填公共 Cloud Bridge;如果你自己运行 hub,点 **Use another Cloud Bridge address**)。弹窗首屏显示 **Copy setup prompt** 时,它下面的那一行(**Using Claude.ai in your browser? Connect it here**)会直接带你到这个开关,并且已经打开。hub 会在新标签页打开:用 GitHub 登录,点击 **Connect**(等待期间,页面上的验证码也会显示在弹窗里,它的前 4 位显示在 chrome-bridge 工具栏图标上)。
2. 确认后的页面会显示 **Now add Cloud Bridge to your AI app**:复制链接,点击 **Open Claude** 或 **Open ChatGPT**,按下面两三行步骤操作。之后,弹窗的 **Add to Claude** / **Add to ChatGPT**(⚙ Settings 中 Cloud AI apps 下方)会复制链接并打开同样的步骤。Claude 每次操作前都会询问;读取类工具(列出标签页、读取页面、截图)可以一次允许、长期有效,其他信任的操作可选择 **Always allow**。

连接期间,弹窗 ⚙ Settings 里 **Cloud AI apps** 那一行会写明这个 Chrome 连接的是哪个 Cloud Bridge 账号(**Connected as @你的 GitHub 用户名**)。如果那不是你的账号,就把开关关掉。这个用户名由 Cloud Bridge 在每次连接时告知,浏览器从不保存它。关闭 **Cloud AI apps** 会立即让这个浏览器退出 Cloud Bridge:浏览器丢弃令牌,hub 也删除这个配置的记录,AI 应用不再列出它。再次打开会重新连接。在连接任何 Chrome 之前就添加的连接器已经带有 Chrome 工具;在 Chrome 连接之前,它们会回复如何连接。公共 hub(`https://cloud-bridge.ivan-seredkin.workers.dev`,[siropkin/cloud-bridge](https://github.com/siropkin/cloud-bridge) 的预览版)由 chrome-bridge 的开发者运行;它保存哪些数据见 [PRIVACY.md](PRIVACY.md)。你也可以自己部署(见其 README)。

**你的 Cloud Bridge 页面**(`<hub>/app`,用 GitHub 登录)列出你连接的 Chrome 配置和你允许的 AI 应用:可以 **Rename** 某个配置(AI 应用之后用这个名字选择它,包括工具的 `profile` 参数和命令行里的 `--profile`;本机上的 chrome-bridge 名字不变)、**Disconnect** 某个配置(弹窗会提示 Cloud Bridge 已断开它;重新打开 Cloud AI apps 即可再次连接)、**Remove** 某个 AI 应用,或 **Delete my data**。它还会实时逐步显示 AI 应用在你的 Chrome 里做了什么(**See everything AI apps did in your Chrome**):每一步的命令(`snap`、`click`…)和网站由本扩展上报,绝不包括你电脑或局域网上的标签页。**Keep details for 24 hours**(默认关闭)还会保留每一步的命令行(输入的文字显示为 `***`)、回答预览和截图,方便你打开某一步的 **Details**,或把一组步骤下载为脚本交给 `node cli.mjs batch` 重放;关闭它会立即删除这些内容。

**AI 应用可以做什么**(`<hub>/app/settings`,从上面的页面进入)为每个 Chrome 配置设置规则:本扩展能替 AI 应用做的每一步(读取页面、点击、在页面里运行代码……)都可以设为 **Allow**、**Ask** 或 **Off**,每一步都用平常的话命名,所在分组的标题说明这一组能做什么(*Acting on pages (can change or send things)*);**Websites AI apps can't use** 列出 AI 应用在该配置中不能读取或操作的网站,包括其子域名(这些网站的标签页仍会出现在 AI 应用看到的列表里,但不带地址和标题;页面里用框架嵌入了其中某个网站时,不能截图,也不能发送可信输入;链接或重定向仍可能把标签页带到这些网站,这时 AI 应用从该标签页拿不到任何内容)。在你修改之前,一切都是允许的;页面会点出在让 AI 应用接近你的邮箱之前该先看的三步:在页面里运行 AI 写的程序、以你的登录身份发送请求、记录页面收发的内容。设为 **Ask** 时,AI 应用每次要做这一步,该 Chrome 前面都会弹出一个 chrome-bridge 小窗口,写明是哪个 AI 应用、哪一步、哪个网站(*“Claude” wants to Run a program the AI wrote inside a page on github.com*),并完整显示具体的那一步:它要输入的文字、要上传的文件,以及页面对它所指的按钮、链接或输入框的叫法(*@e7 is “Send” (button)*)。完整的这一步只显示在你 Chrome 里的这个窗口中;Cloud Bridge 收到的那一份里,输入的文字和文件名仍是 `***`。窗口提供 **Allow once** 和 **Deny**;Allow once 只放行这一步,下一步会再问,45 秒内不回答算作拒绝,你允许之前什么都不会执行(而且只在你被问到的那个标签页和网站上执行);上传设为 Ask 时,来自网页链接的文件要等你允许之后才会去取。如果 Cloud Bridge 在你允许某个应用时发现它自称 Claude 或 ChatGPT、访问权限却发往别处,并给它做了标记,窗口里会写成 *An app calling itself “Claude”*。某一步被关闭或被拒绝时,AI 应用会被告知(以及在哪里修改),并在不用它的情况下完成任务;关闭再打开 Cloud AI apps 后,规则仍属于这个配置。在与 Cloud Bridge 的连接把你的规则送到之前,扩展不会替 AI 应用执行任何步骤;如果 Chrome 读不出这个配置已保存的 id(规则就存在这个 id 名下),扩展根本不会连接,弹出窗口会说明这一点。Cloud Bridge 自己的页面(这些设置、你的 Activity、各个批准页面)只属于你:AI 应用无法在你的 Chrome 里读取或操作它们,所以改不了这些规则,这一点也没有任何设置可以关闭。本机智能体不受影响。

两条连接同时开启时,智能体会看到:

- **每条连接拥有它驱动的标签页。** 另一条连接驱动的标签页,对你只读(`snap`、`shot`、`measure`、`console`、`ask`、`perf`、`net`)。在上面执行操作会被拒绝,并给出下一步:打开你自己的标签页。
- **`tabs`** 会给另一条连接驱动的标签页标上 `"link":"Cloud Bridge"`(或 `"link":"local"`)。**`close --all`** 只关闭你这条连接的标签页,其余的以 `skipped` 和 `note` 报告。
- **云端 AI 应用每一步有一个工具,另有两个通用工具**:`chrome_tabs`、`chrome_snap`、`chrome_text`、`chrome_shot`、`chrome_measure`、`chrome_wait`、`chrome_release`(标记为只读,可以一次允许,不必每次确认),以及 `chrome_open`、`chrome_nav`、`chrome_click`、`chrome_fill`、`chrome_press`、`chrome_upload`、`chrome_close`(仍会询问,除非你选择 **Always allow**)。`chrome {command}` 接受任意浏览器命令行,语法与 CLI 相同;`chrome_batch {lines}` 一次往返执行多条。`shot` 直接返回图片(无需文件名)。`upload` 接受公开的 `https://` 链接或文件字节(base64 或 `data:` URL),最大 10 MB;链接由 Cloud Bridge 自己下载(只访问公网地址,不会触及你的内网),也不会读取你的磁盘。`fetch --out <name>` 和 `net --har <name>` 不写入你的磁盘,而是把文件保存在 Cloud Bridge 上,并返回一个下载链接:有效期一小时,只有登录 Cloud Bridge 的你本人能打开(AI 应用也可以通过它的连接读回该文件)。读取你的磁盘或剪贴板、或管理本地安装的命令(不带文本的 `paste`、`start`、`extreload`…)会被拒绝,并说明替代做法。一次调用有 50 秒(AI 应用等待一次调用的回答大约一分钟):等待或交给你操作的时间不会超过它,到时会告诉 AI 应用再次调用;`chrome_batch` 在这之后不再开始新的一行。工具遇到它没有的参数会拒绝,而不是忽略它继续执行。连接了多个配置文件时,每个工具都接受 `profile`。
- **云端 AI 应用只能访问公共网页**:通过 Cloud Bridge 时,`open`、`nav` 和 `fetch` 会在执行前拒绝 `localhost`、私有和链路本地地址(你的路由器、NAS、本桥接自己的端口)、`*.local` 名称以及 `file:` / `data:` / `view-source:` 页面。即使标签页之后还是到了这类地址(页面自行跳转、点击链接、重定向),云端也无法读取或操作它:把它带到那里的 AI 应用只能把它导航回公共页面、释放或关闭,而你自己在那里打开的标签页它完全碰不了(`net` 也会略去发往这类地址的请求;`tabs`、`doctor` 和 `open` 的回答给出这类标签页时不含地址和标题,只用 `offLimits` 说明它在哪里)。页面里嵌有来自这类地址的框架(frame)时,云端不能对它 `shot`,也不能发送可信(`--trusted`)输入:截图会拍到那个框架,真实的点击或按键可能落在它里面。Cloud Bridge 自己的页面也按同样方式处理。页面自己拒绝的云端 `fetch`(CORS、CSP)绝不会在页面之外重试,因为在那里重定向可能落到上述任何地址而无人察觉。本地智能体不受影响。指向你内网的公共域名不会被拦下。

## 对比一览

依据下方链接的官方文档核对于 2026-11-30。这是工作流取舍,不是排名或性能基准。

| 方案 | 适用场景 |
|---|---|
| **Chrome Bridge** | 小型 MIT 开源扩展加本地 Node 服务器/CLI,没有第三方运行时依赖。围绕已有 Chrome 标签页、shell 命令、局部/差量快照、页内操作播报和显式配置路由设计。本地智能体可以直接使用已连接配置中的任何标签页,不会事先询问;你能在标签页上看到它的操作,并可随时收回标签页。 |
| **[Playwright 扩展 + MCP](https://github.com/microsoft/playwright/tree/main/packages/extension#readme)** | 同样能连接已有登录状态的标签页。文档列有连接审批、各客户端独立标签页分组和断开控制。适合采用 MCP 的工作流。 |
| **[Playwright CLI + skills](https://github.com/microsoft/playwright-cli)** | 为编码智能体提供 shell 命令,不依赖 MCP。`playwright-cli attach --extension=chrome` 通过 Playwright 扩展连接你正在运行的 Chrome:由你批准连接并挑选标签页,每个会话有自己的标签页分组。`playwright-cli show` 打开一个面板,用来观察和控制各个会话。适用于任何能执行 shell 命令的智能体。开源(Apache-2.0)。 |
| **[Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)** | Chrome DevTools 团队的 MCP 服务器,附带 `chrome-devtools` CLI 和 skills。在 `chrome://inspect/#remote-debugging` 打开远程调试后,加上 `--autoConnect` 就能连接你正在运行的 Chrome(需要 Chrome 144 或更新版本)。每次调试会话 Chrome 都会请求许可,并显示一条提示横幅。同时打开多个配置时,它连接默认的那个。开源(Apache-2.0)。 |
| **[Browser MCP](https://browsermcp.io)** | 一个扩展加一个本地 MCP 服务器,面向 Claude Code、Cursor、Codex 和其他 MCP 应用。你用一个六位数代码授权一次;之后智能体在自己的标签页分组里工作,把标签页拖进分组就是交给它。弹窗里的 **Stop** 会暂停所有智能体。它的 MCP 服务器开源(Apache-2.0)。 |
| **[ChatGPT 浏览器扩展](https://learn.chatgpt.com/docs/chrome-extension)** | 让 ChatGPT 桌面应用在 Chrome、Edge、Brave、Opera 或 Vivaldi 中读取并操作你已登录的网站。ChatGPT 按网站询问(Allow once、Allow for this site、Allow for all sites、Decline),并维护允许名单和屏蔽名单。仅限 ChatGPT,且需要桌面应用。 |
| **[Claude in Chrome + Claude Code](https://code.claude.com/docs/en/chrome)** | 在 Claude Code 及其 VS Code 扩展内集成浏览器测试、表单填写和调试,并复用浏览器登录状态。需要直接订阅 Anthropic 套餐(Pro、Max、Ultra、Team 或 Enterprise)并用 claude.ai 账号登录([详见下文](#claude-in-chrome-requires-a-claudeai-subscription))。 |

如果你喜欢 Chrome Bridge 的命令接口、可见操作反馈和较小的依赖范围,可以选择它。适用于任何智能体是它与 Anthropic、OpenAI 自家集成的区别,不是与 Playwright、Chrome DevTools MCP 或 Browser MCP 的区别。复用登录态、无障碍快照、开源、CLI 和人工控制都不是独有能力。

CI 中可重复执行的回归测试可考虑 [Playwright Test](https://playwright.dev/docs/intro)。Chrome Bridge 的交互式检查不能替代测试运行器。安装仍需扩展、Node 和本地服务器;部分网站或命令需要人工介入或可见标签页。

目前没有已公布的同条件对比基准证明 Chrome Bridge 比这些替代方案更快、更安全、更可靠或更省 token。演示只展示特定页面上的能力,不代表优于其他工具或兼容所有网站。

### "Claude in Chrome requires a claude.ai subscription"

这是按 API 用量计费的 Claude Code 用户运行 `claude --chrome` 时报告的提示([anthropics/claude-code#17656](https://github.com/anthropics/claude-code/issues/17656))。[Claude 的文档](https://code.claude.com/docs/en/chrome)写明:它的 Chrome 集成不能通过 Amazon Bedrock、Google Cloud 的 Agent Platform(Vertex)或 Microsoft Foundry 使用;用 API 密钥或长期令牌登录时保持关闭;启用了零数据保留(Zero Data Retention)的组织也无法使用。

chrome-bridge 自己不需要登录任何账号:只要智能体能执行 shell 命令就能用,不管它通过什么途径访问模型。本地连接不会向 chrome-bridge 的开发者发送任何内容;智能体从页面读到的内容,会发给你已经选定的模型提供商。上表中的 Playwright CLI 和 Chrome DevTools MCP 同样不依赖 Claude 套餐。

### Chrome 136 破坏了复制(或复用)Chrome 配置的老办法

从 Chrome 136(2025 年 5 月)起,Chrome 在默认配置上会忽略 `--remote-debugging-port`,复制出来的配置又会丢失登录态("Failed to decrypt"、"Chrome is already in use")。chrome-bridge 运行在你已经打开的 Chrome 里,这些问题都不存在:不需要调试端口,不需要复制配置,不需要重启浏览器。

从 Chrome 144 起,Chrome 自带了一条回来的路:在 `chrome://inspect/#remote-debugging` 打开远程调试,Chrome DevTools MCP(`--autoConnect`)这类工具就能连接你正在运行的 Chrome。每次新的调试会话 Chrome 都会请你许可,同时打开多个配置时连接默认的那个;chrome-bridge 只在安装时授权一次,由你指定配置。

## 安全

你要把已登录的浏览器交给智能体,所以设计前提是你想看着它工作。

- **默认仅本地。** 服务器只监听 `127.0.0.1`,并拒绝来自网页的请求,你访问的网站无法驱动它。命令还必须用只有你的用户账户能读取的密钥签名,这个密钥在服务器第一次启动时自动生成(见安装细节里的「本地密钥」)。因此同一台电脑上**其他用户账户**运行的程序无法发送命令;如果 9333 端口上的程序无法证明自己持有同一个密钥,CLI 也不会把你的命令发给它。扩展每次连接时也用同一个密钥向服务器证明自己,而且只在服务器先证明之后才这样做,因此其他账户既不能向你的扩展冒充服务器,也不能向服务器冒充你的扩展。你自己运行的程序始终可以驱动桥接器。无法证明自己的扩展连接不上。[Cloud Bridge](#cloud-bridge预览) 是另一条独立的连接,配对某个配置之前一直关闭:开启期间,命令及其结果会经过一个中转站(开发者运行的,或你自己的)。
- **代码可读。** 扩展由四个未压缩的脚本(`background.js`、`commands.js`、`popup.js`、`ask.js`)、两个页面(`popup.html`、`ask.html`)和一个 manifest 组成,都在 [`extension/`](extension) 里,没有构建步骤。应用商店版就是这些文件,从发布标签打包而成。想核对的话,在你的 chrome-bridge 文件夹里运行:

  ```sh
  d=$(mktemp -d) && curl -sL -o "$d/cb.crx" 'https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx3&prodversion=999.0&x=id%3Dkmhjlnokjigmnimgjjmiahlinjbcebkg%26uc'
  unzip -q "$d/cb.crx" -d "$d/store"   # unzip 会警告开头有多余字节(商店的签名头):属正常
  mkdir "$d/tag" && git fetch -q --tags && git archive "v$(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$d/store/manifest.json")" extension | tar -x -C "$d/tag"
  diff -r "$d/store" "$d/tag/extension"
  ```

  唯一的差异是商店加上的内容:`manifest.json` 里的一行 `update_url` 和 `_metadata/` 文件夹(商店的签名)。
- **页面内容不可信。** 桥接器返回的任何内容都可能含有提示注入;智能体应遵循的规则见 [skill](.claude/skills/chrome-bridge/SKILL.md)。小心 `upload`:它会把智能体指定的任意本地文件读进页面。永远不要让页面决定附加什么文件。
- **发现漏洞?** 请私下报告:[SECURITY.md](SECURITY.md) 里有报告表单,也写明了哪些受保护、哪些不受保护。
- **导出的历史不含敏感信息。** `history --batch` 会把键入和粘贴的文本、对话框回答和上传路径注释掉,所以导出的文件是需要先修改的草稿,不能直接运行:文件开头两行说明了这一点。
- **部分命令会挂载 Chrome 调试器。** `net`、`emulate`、`shot`、`upload` 和 `dialog` 会挂载。运行期间 Chrome 会显示 "started debugging this browser" 提示条,命令结束后自动消失。页面能检测到调试器,反爬系统可能会标记该会话。`snap`、`click`、`fill`、`eval` 等其他命令不挂载——但在安全策略(CSP)禁止页面执行动态代码的网站上(GitHub、Hacker News、MDN 等),每条命令都会短暂挂载。`snap --text` 在这些网站上也从不挂载。

## 命令

操作标签页的命令都接受一个 `<match>`:标签页 URL 或标题的一部分,或精确的 `id:<tabId>`。`node cli.mjs help <command>` 只打印该命令的用法。包含所有参数的完整参考见 [reference/commands.md](.claude/skills/chrome-bridge/reference/commands.md),注意事项见 [reference/recipes.md](.claude/skills/chrome-bridge/reference/recipes.md#gotchas)。

- **读取:** `snap` · `shot` · `measure` · `perf` · `console` · `net` · `fetch` · `eval` · `ask`
- **操作:** `click` · `fill` · `type` · `paste` · `press` · `hover` · `drag` · `scroll` · `upload` · `clear` · `dialog`
- **标签页:** `tabs` · `open` · `nav` · `close` · `activate` · `wait`(`--js` 轮询页面条件,`--human` 把标签页交给你)
- **设备视图:** `emulate` · `unemulate` · `resize` · `grid`
- **整理:** `mark` · `release` · `note` · `watch` · `history` · `doctor` · `batch`
- **服务器:** `start` · `stop` · `health` · `profiles` · `extreload` · `swlogs`

## 本地诊断日志

**后台优先:** 读取、合成事件、直接操作文件输入框的上传和 CDP 截图不会激活标签页。可信输入与文件选择器上传需要页面被视为处于前台,隐藏时会拒绝而非自动切换。`emulate <match> focus` 可以满足这一点,且不移动任何标签页或窗口:标签页还会以正常速率绘制帧、运行定时器,后台标签页和被遮挡的窗口都一样(2026-12-02 在 macOS 的 Chrome 158 上实测;在 Linux 上,页面在变化的后台标签页即使这样每秒也只绘制几帧:可信输入仍然有效,`perf` 会提示改用 `activate`)。只在被看到时才加载或播放动画的页面(懒加载列表、数字滚动、弹出层的展开动画)在隐藏的标签页里会一直停着:在那里超时的 `wait` 会说明这一点,`measure` 在量到的尺寸为 0 或页面带有动画时也会说明,两者都会提示 `emulate <match> focus`。bridge 从不自动开启它,因为页面会认为自己正被查看。截图回退只使用已经激活的目标页,不会自动切换;只有显式的 `activate` 才会改变标签页和窗口焦点,它是第二选择。详见[焦点策略表](.claude/skills/chrome-bridge/reference/recipes.md#minimize-focus-changes)。

安全检查覆盖批量关闭和排队的 `--diff` 操作: `close --all` 不能关闭用户已收回的标签页;排队操作在标签页释放或命令期限届满后不会开始,已开始的操作仍可能完成。应用抛出的 `EvalError` 不会触发代码重放。`fetch --csrf` 要求标签页与请求具有相同的 HTTP(S) 来源,绑定已验证的文档并仅在隔离环境执行,拒绝重定向。页面内的操作历史在导航和扩展工作线程重启时清空;当前页面仍可读取自己的提示面板。二进制下载按解码后的字节限制大小。

`eval` 出现语法错误时,CLI 会在可用时补充本地检查的行号和列号,但不回显代码。重试前请修正 JavaScript 或 shell 引号;复杂代码可通过 `eval <match> -` 从标准输入传入。检查只在 Chrome 报告语法错误之后运行,不会因 Node 版本较旧而阻止浏览器支持的新语法。

需要日后分析失败、重复重试或缺失功能时,在扩展弹窗的 ⚙ Settings 中打开 **Diagnostic logs**。默认关闭,仅保存在本机,设置适用于所有已连接的 Chrome 配置。滚动日志上限可设为 1-100 MiB,默认 10 MiB;开启后会直接显示上限(修改即保存)和日志文件夹,也可以删除日志。

`.diagnostics/` 中的 JSONL 文件记录关联的命令结果、耗时、错误类别和保护隐私的指纹,不保存原始页面内容、输入值或 eval 代码。`watch`/`history` 仍保留在内存中;命令活动不写入 `server.log`。详见[采集、隐私与后续分析](docs/diagnostics.md)。

弹窗控制支持 Chrome 117 起的版本。设置写入结果不确定时会重新查询状态;查询失败则显示未知状态和重试按钮,不会把旧值当作已确认状态。释放一个标签页后仍保留其余标签页的控制。日志会修复不完整的 JSONL 末行,health 提供本次启动的丢失和恢复计数;诊断结果还记录部分配置失败以及实际执行命令的扩展版本。

## 安装细节

<details>
<summary>升级、端口、Windows、多个 Chrome 配置</summary>

**升级。** 一条命令即可更新下载的代码,并让服务器在新代码上重启:

```bash
node cli.mjs update
node cli.mjs extreload   # 仅限解压安装,且 health 提示时才需要
```

`update` 会让代码与你的扩展保持一致:解压安装跟随分支;应用商店安装则切换到与 Chrome 已装扩展相同的发布版本,因为最新代码可能领先于应用商店。它从不移动本地修改或提交,`update --check` 可先查看计划。任何不一致 `health` 都会提示:拉取代码后服务器仍在运行旧代码,或扩展比下载的代码旧或新。

**应用商店安装。** Chrome 会自动更新扩展,但不会更新你下载的桥接器。扩展只在两次任务之间安装更新,绝不会在命令运行中或有标签页被驱动时安装。两者不一致时,`health`(以及该配置文件上的每条命令)都会提示,弹窗也会显示横幅,并提供 **Copy update prompt** 按钮,方便交给智能体。解决办法是 `node cli.mjs update`。

**服务器停了。** 服务器挂掉或机器重启后,智能体的 health 检查会失败,智能体会用 `node cli.mjs start` 自行重启。

**本地密钥。** 服务器第一次启动时会生成一个随机密钥,只有你的用户账户能读取:macOS 在 `~/Library/Application Support/chrome-bridge/`,Linux 在 `~/.config/chrome-bridge/`(设置了 `$XDG_CONFIG_HOME` 时用它),Windows 在 `%LOCALAPPDATA%\chrome-bridge\`。CLI 用它为每条命令签名,你无需接触它。其他账户可能读到的密钥会在下一条命令时被替换,被删除的密钥会自动重建。如果命令提示端口上的程序 *couldn't prove it is this OS user's chrome-bridge server*,说明占着端口的是别的程序(常常是更新之前启动的旧桥接服务器),提示的最后一句就是解决步骤:查看谁占着端口,退出它,然后运行 `node cli.mjs start`。`stop` 帮不上忙:同一项检查也会拒绝它。这项检查与端口绑定:从另一个端口把请求转给你的桥接服务器的程序,会得到同样的提示并被拒绝(需要服务器是用 1.36.61 或更新的版本启动的:`update` 会重启它)。接受了连接却始终不应答的程序只等五秒;接受连接后就断开、或者根本不是网页服务器的程序同样会被指出:两者都给出同样的步骤(提示为 *holds the port and does not answer*),`start` 也不会在这个端口上启动任何东西。在不允许本地连接的环境里(例如智能体的沙箱)运行命令,会提示 *this program is not allowed to connect to 127.0.0.1:9333*:桥接服务器没有被询问,可能正在运行,请在允许本地连接的地方运行这条命令(在沙箱里 `start` 不会启动任何东西,`stop` 也不会停止任何东西)。`health`、`start` 和 `profiles` 也做同样的检查,并说明那个程序的应答像不像桥接服务器;`update` 也绝不会因为这样一个程序的说法而把你的副本退回到旧版本。扩展通过 Chrome 的 native messaging 读取这个密钥:服务器会注册一个小助手程序(该文件夹里的 `native-host.sh`,Windows 上是 `native-host.cmd`),写入每个已安装 Chromium 浏览器的文件夹(Windows 上写入注册表)以及正在运行的 Chrome 的 `--user-data-dir`。通过 Web Store 更新到 1.34 时,Chrome 会请你接受一次新的「与协作的本地应用通信」权限,接受之前扩展会暂停。如果弹窗提示这个浏览器无法连接 Chrome Bridge,用它的 **Copy fix prompt** 把修复方法交给你的智能体。弹窗复制的提示里写出的桥接器文件夹,只来自你自己的服务器通过那条用密钥验证过的连接告诉扩展的内容;否则不管端口上的程序怎么回答,提示里只说这个文件夹通常在哪里。

**端口。** 所有组件都用 `127.0.0.1:9333`。`BRIDGE_PORT` 可以移动服务器和 CLI,但扩展始终连接 9333,所以还得修改 `extension/background.js`。如果 `BRIDGE_PORT` 不是端口号(1 到 65535),每条命令都会拒绝,服务器本身也不会启动,并给出同样的说明(*is no port number*);数字两边的空格会被去掉(cmd.exe 的 `set BRIDGE_PORT=9333 && …` 会留下一个)。如果你的账户无权监听这个端口(多数系统上是 1024 以下的端口),服务器会用一行说明原因后退出(*this account may not listen on …*),`start` 会立刻把这一行显示出来。如果这个端口是 Node 和浏览器一样拒绝连接的端口(例如 6000 和 10080),每条命令和服务器本身都会拒绝,并用一行说明原因、给出另一个端口(*is one Node refuses to connect to*);`start` 不会在那里启动任何东西。`server.log` 里出现 9333 `is already taken` 时,同一行会说明是谁占着端口(用的是每条命令都做的那项检查):是你自己的桥接服务器(直接用它),还是别的程序,并给出解决步骤。常常是另一个检出里的旧服务器,`node <那个仓库>/cli.mjs stop` 即可释放。想自己查看:`lsof -nP -iTCP:9333 -sTCP:LISTEN`(Windows 上用 `netstat -ano | findstr :9333`)。它只列出监听这个端口的程序,不列出连到它的程序;如果那一行只写着 `node`,用 `ps -p <PID> -o command=` 看它运行的是什么。如果 `lsof` 什么也没列出,要么那个程序刚刚退出(再运行一次 `start`),要么占着端口的是另一个账户的程序,得由那个账户或管理员来退出它。

**Windows。** `install.sh` 需要 bash(Git Bash 可以)。桥接器本身是纯 Node,`node server.mjs` 和所有 `cli.mjs` 命令在任何平台都能用。

**多个 Chrome 配置。** 在每个配置里加载扩展即可,智能体可以并行驱动它们。如果多个配置里都有匹配的标签页,命令会被拒绝,直到智能体用 `--profile <name>` 指明(`cli.mjs profiles` 会列出它们)。这样智能体绝不会在你以为操作工作浏览器时点进个人浏览器。不要在同一个配置里同时加载应用商店版和解压版,桥接器同样会拒绝并提示你移除其中一个。

**AI 功能。** `ask`、`snap --find` 和 `console --ask` 使用 Chrome 内置的 Gemini Nano,需要 Chrome ≥ 148(它们在页面里运行,Prompt API 在页面中比在扩展中晚提供)。这些命令在 Chrome 已有模型后才使用它,不会自己触发下载(数 GB;在任意页面的 DevTools 控制台运行 `await LanguageModel.create()` 可触发)。Chrome 只在桌面电脑上提供该模型:Chrome 配置文件所在磁盘至少有 22 GB 可用空间,并且显存超过 4 GB,或内存 16 GB 且 CPU 4 核以上([Chrome 的要求](https://developer.chrome.com/docs/ai/prompt-api));没有它,其他命令照常工作。

</details>

## 卸载

工具栏弹窗 → ⚙ → **Remove Chrome Bridge**:

1. 点击 **Copy uninstall prompt**,把提示粘贴给你的 AI 智能体。它会运行 `node cli.mjs uninstall`,先列出将要删除的内容(本地服务、`~/.claude/skills` 里的智能体技能、桥接器文件夹及其日志和设置,以及本地密钥文件夹和 Chrome 指向其助手程序的注册,除非另一个桥接器文件夹仍在使用它们),你同意后再删除(`uninstall --yes`)。不会删除你的任何内容:有本地修改、未跟踪文件、stash、其他 worktree 或 origin 没有的提交(任何分支、标签或分离的 HEAD)的 git 仓库会保留并列出,位于其他 git 项目里或作为子模块的桥接器文件夹也会保留;没有 git 的下载版本会先把你保存的 `recipes/` 移到旁边。
2. 点击 **Remove extension**:Chrome 会请你确认。这也会删除扩展保存的所有内容,包括 Cloud Bridge 的登录。

## 开发

`node test/selftest.mjs` 用模拟扩展做端到端检查(不需要 Chrome)。CI 在每次 push 时运行它。提交修复或报告问题:见 [CONTRIBUTING.md](CONTRIBUTING.md)。维护者自己的规则(版本号、标签、风格)见 [AGENTS.md](AGENTS.md) 的 *Developing* 一节。

npm 包是 [`@siropkin/chrome-bridge`](https://www.npmjs.com/package/@siropkin/chrome-bridge):`npx @siropkin/chrome-bridge` 会把本仓库克隆到 `~/.chrome-bridge` 并启动。npm 上不带作用域的 `chrome-bridge` 是一个无关项目。要固定版本,请签出一个标签(`git tag -l`)。

## 许可证

MIT
