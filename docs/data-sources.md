# 資料來源清單

本文件列出本專案每日爬取/抓取的所有來源，以 `src/fetchers/` 下的 4 支 fetcher 為分組單位。配置的權威來源是當前 theme 的 [`themes/ai-builder/sources.yaml`](../themes/ai-builder/sources.yaml)（預設 theme 為 `ai-builder`）；feed 基礎清單則在來源註冊表 [`src/sources/registry.js`](../src/sources/registry.js)，theme 的 `phison_overlay` 再附加 Phison 相關來源。

> **Last verified against `themes/ai-builder/sources.yaml`: 2026-12-22** — 與 sources.yaml 對齊的最近確認日期。修改 sources.yaml 或本文件時請一併更新此日期。

> 更新規則：新增或調整來源時，請同步修改 `themes/ai-builder/sources.yaml`（feed 基礎清單在 `src/sources/registry.js`）並更新本表，然後執行 `npm run check:sources` 驗證沒有漏。

---

## 抓取管線總覽

| Fetcher | 對應檔案 | 抓取機制 |
|---|---|---|
| `feeds` | `src/fetchers/miniflux.js` + `src/fetchers/providers/native-rss.js` | RSSHub routes / 原生 RSS / 原生 JSON API（來源於 `src/sources/registry.js` 基礎清單 + theme 的 `phison_overlay`，依各來源的 provider chain 分派） |
| `github-trending` | `src/fetchers/providers/github-trending-html.js` | cheerio 抓 `github.com/trending` HTML + Octokit 補資料 |
| `github-search` | `src/fetchers/providers/github-search-api.js` | Octokit `/search/repositories`，依 topic + `created:>30daysAgo` |
| `github-developers` | `src/fetchers/providers/github-developers-api.js` | Octokit `/search/users` + 取使用者最新的非 fork repo（72h 視窗） |

RSSHub：`themes/ai-builder/sources.yaml` → `rsshub_urls` 指向自架實例 `http://localhost:1200`（`docker/aggregator/`）。公共實例已於 2026-06-06 cutover 退役；原生 RSS 來源改由自架 Miniflux 統一拉取，只剩 `dev-to-top` / `anthropic-news` / `hackernews` / `hf-daily-papers` 這幾條 chain 會用到 RSSHub，失敗時往 jina / firecrawl 遞補。

可用 `RSSHUB_URL` 環境變數強制指定單一實例（會停用 fallback，僅供本地除錯）。

---

## 1. `feeds` — RSS / RSSHub / JSON 綜合來源

基礎清單 `src/sources/registry.js` 有 76 個來源（截至 2026-12-22，含 GitHub、排行榜、MOPS 等非 RSS 來源，不含 Phison overlay），其中 58 個 feed 由 Miniflux 抓取（含 overlay）。依分類整理如下。

### 1.1 透過 RSSHub

| 名稱 | RSSHub Route | 分類 | 每次取回上限 |
|---|---|---|---|
| Hacker News | `/hackernews/index` | community | 30 |
| Show HN | `/hackernews/show` | community | 15 |
| Dev.to Top (Week) | `/dev.to/top/week` | community | 15 |
| Anthropic News | `/anthropic/news` | AI 公司 | 10 |
| HuggingFace Daily Papers | `/huggingface/daily-papers` | 論文 | 15 |

> Hacker News 額外透過 Algolia API 補上分數與留言數。

### 1.2 透過原生 JSON API

| 名稱 | URL | 分類 | 每次取回上限 |
|---|---|---|---|
| Lobsters | `https://lobste.rs/hottest.json` | community | 15 |

### 1.3 透過原生 RSS / Atom（依分類分群）

#### 1.3.1 community（→ `pulse.hn` / `pulse.lobsters`）

| 名稱 | URL | 上限 |
|---|---|---|
| Changelog | `https://changelog.com/feed` | 10 |

#### 1.3.2 中文社群（→ `pulse.chinese_community`）

| 名稱 | URL | 上限 |
|---|---|---|
| SegmentFault | `https://segmentfault.com/feeds` | 10 |
| OSChina | `https://www.oschina.net/news/rss` | 5 |
| iThome | `https://www.ithome.com.tw/rss` | 10 |

#### 1.3.3 AI 部落格（→ `pulse.ai_bloggers`）

| 名稱 | URL | 上限 |
|---|---|---|
| Simon Willison | `https://simonwillison.net/atom/everything/` | 10 |
| Gary Marcus | `https://garymarcus.substack.com/feed` | 5 |
| Karpathy | `https://karpathy.substack.com/feed` | 5 |
| Eugene Yan | `https://eugeneyan.com/rss/` | 5 |
| Hamel Husain | `https://hamel.dev/index.xml` | 5 |
| Lilian Weng | `https://lilianweng.github.io/index.xml` | 5 |
| Sebastian Raschka | `https://magazine.sebastianraschka.com/feed` | 5 |
| Latent Space | `https://www.latent.space/feed` | 5 |

#### 1.3.4 系統/底層（→ `pulse.ai_bloggers`）

| 名稱 | URL | 上限 |
|---|---|---|
| Phoronix | `https://www.phoronix.com/rss.php` | 10 |
| LWN | `https://lwn.net/headlines/rss` | 10 |

#### 1.3.5 大廠技術 / AI 公司（→ `tech.vendor`）

| 名稱 | URL | 分類 | 上限 |
|---|---|---|---|
| Google AI Blog | `https://blog.google/innovation-and-ai/technology/ai/rss/` | AI 公司 | 10 |
| OpenAI | `https://openai.com/news/rss.xml` | 大廠技術 | 8 |
| Microsoft Research AI | `https://www.microsoft.com/en-us/research/feed/` | 大廠技術 | 8 |
| AWS ML Blog | `https://aws.amazon.com/blogs/machine-learning/feed/` | 大廠技術 | 8 |
| NVIDIA Developer Blog | `https://developer.nvidia.com/blog/feed` | 大廠技術 | 8 |
| Meta Research | `https://research.facebook.com/feed` | 大廠技術 | 8 |
| TensorRT Model Optimizer Releases | `https://github.com/NVIDIA/TensorRT-Model-Optimizer/releases.atom` | 大廠技術 | 10 |
| OpenVINO Releases | `https://github.com/openvinotoolkit/openvino/releases.atom` | 大廠技術 | 10 |
| AMD ROCm Blog | `https://rocm.blogs.amd.com/blog/atom.xml` | 大廠技術 | 10 |
| ROCm Releases | `https://github.com/ROCm/ROCm/releases.atom` | 大廠技術 | 10 |
| DirectX Developer Blog | `https://devblogs.microsoft.com/directx/feed/` | 大廠技術 | 10 |
| Chips and Cheese | `https://chipsandcheese.com/feed` | 大廠技術 | 20 |

> 2026-09-11 新增後四者（加速器廠商的影像/影片角度）。操作者要求追蹤 Intel / AMD / NVIDIA 在影片圖片領域的動作，兩個面向都要：**硬體與 runtime 支援**（我的卡能不能跑、跑多快）以及**廠商自家的影像模型**。三家都沒有影像專屬的 feed，所以收的是領域通用 feed，由 `sections/tech/curator.md` 的「廠商硬體 / runtime 這一側」規則把範圍收回影像/影片相關項目；其餘照一般 `vendor` 標準審。
>
> 實測落地驗證：`nvidia-cosmos-commits` 帶回 `Add ModelOpt FP8 Cosmos Framework inference`、`trt-model-optimizer-releases` 帶回 `Muse Glimmer AutoQuant recipe`——都是影像生成路徑上的量化工作。`rocm-blog` 同時帶回 `4-bit KV Caching in LMCache`，那是 LLM 不是影像，正是 curator 規則要擋下的那一類。
>
> **依實測活性排除兩個**：`intel/intel-extension-for-pytorch`（最後一筆 2025-12，停更 9 個月）、`nvidia-cosmos/cosmos-predict2.5`（最後一筆 2026-06，且該 commit 就是導向 Cosmos 3 的 redirect）。NVIDIA 的 generative-ai 分類 feed 與已收的 `nvidia-developer-blog` 重複，亦不收。
>
> `rocm-releases` 為季度節奏（最後一筆 2026-07-16），常態落在 16 天抓取視窗外——這是預期行為，不是故障。

#### 1.3.6 aiDAPTIV+ / SSD-AI 關聯（→ `tech.aidaptiv`）

| 名稱 | URL | 上限 |
|---|---|---|
| aiDAPTIV-Phison Releases | `https://github.com/aiDAPTIV-Phison/aiDAPTIV/releases.atom` | 10 |
| StorageReview | `https://www.storagereview.com/feed` | 30 |

> Phison Blog / vLLM Releases / LMCache Releases / SK Hynix News / BlocksAndFiles 透過 theme 的 `phison_overlay` 提供，見 §5。
>
> Samsung Semiconductor（`https://news.samsung.com/global/feed`）已於 2026-11-28 移除：這個 feed 是三星的消費性產品新聞室（Galaxy、SmartThings），不是半導體專用 feed，61 份報告（2026-09-20 到 2026-11-28）只被選用 1 則。

#### 1.3.7 圖像生成 / Diffusion（→ `tech.vendor`）

| 名稱 | URL | 上限 |
|---|---|---|
| Diffusers Releases | `https://github.com/huggingface/diffusers/releases.atom` | 10 |
| ComfyUI Releases | `https://github.com/Comfy-Org/ComfyUI/releases.atom` | 10 |
| ComfyUI Blog | `https://blog.comfy.org/feed` | 10 |
| stable-diffusion.cpp Commits | `https://github.com/leejet/stable-diffusion.cpp/commits/master.atom` | 20 |
| ComfyUI Discussions | `https://github.com/Comfy-Org/ComfyUI/discussions.atom?discussions_q=sort%3Adate_created` | 25 |
| stable-diffusion.cpp Discussions | `https://github.com/leejet/stable-diffusion.cpp/discussions.atom?discussions_q=sort%3Adate_created` | 25 |
| Sander Dieleman | `https://sander.ai/feed.xml` | 10 |
| fal Blog | `https://blog.fal.ai/rss/` | 7 |
| Stable Diffusion Art | `https://stable-diffusion-art.com/feed/` | 10 |

> 2026-07-24 新增：操作者主要工作轉為 diffusion transformer (DiT) 圖像專案，`interests.yaml` 的 `diffusion` interest 同日升為 core。ComfyUI 已遷移至 Comfy-Org 組織，使用新 URL。
>
> 2026-09-09 新增 ComfyUI Blog 與 stable-diffusion.cpp：`comfyui-releases` 只帶版本號，敘事層在部落格；sdcpp 是操作者點名的本地 diffusion 執行環境，用 commit feed 而非 release——它以滾動 nightly tag 發 release，標題形如 `master-843-462d675` 且內文為空，實測一天 6 筆零資訊。

> 2026-11-28 新增 5 個 feed，補上 r/StableDiffusion 退場後缺的實作者社群（Reddit 所有端點從這台主機都回 404）。實測皆回 HTTP 200：兩個 GitHub Discussions feed 各 25 筆（Atom 上限），最新一筆分別是 2026-11-27 與 2026-11-28，每天約 0.5 筆新貼文；網址必須帶 `discussions_q=sort%3Adate_created`，否則依最後活動排序而不是開串時間。兩個 feed 同時有求助串和實測串，目前找不到能用來過濾的標題規則，所以不在來源端過濾，改由 tech curator 的 prompt 篩選，只取有可用資訊的貼文（實測數字、可重現的做法、有細節的發布）。
>
> Sander Dieleman（10 筆，最新 2026-08-24）、fal Blog（7 筆，最新 2026-10-20）、Stable Diffusion Art（10 筆，最新 2026-11-19）是部落格。前兩者一兩個月才發一篇，時效範圍（只收發布日落在最近幾天內的項目）設為 30 天，否則 4 天的預設值下永遠進不了 curator。Stable Diffusion Art 的 `robots.txt` 從這台主機只拿到 Cloudflare 驗證頁（HTTP 403），讀不到內容，所以沒有查到明確禁止抓取的聲明；feed 本身用預設與 Miniflux 的 user agent 都回 200，因此保留。
>
> `hf_trending` 另外抓取 `text-to-image`、`text-to-video`、`image-to-video` 三個 trending 清單：與全站前 20 名的重疊分別是 1、0、1 個模型，三個清單彼此重疊 0 個，各自帶來 29 到 30 個新模型。staging 保留全站 15 個，加上最多 10 個只出現在這三個清單的模型（三個清單輪流取）。

#### 1.3.7a 引擎層：kernel、attention、量化、步間快取（→ `tech.vendor`）

| 名稱 | URL | 上限 |
|---|---|---|
| LightX2V Commits | `https://github.com/ModelTC/LightX2V/commits/main.atom` | 20 |
| SageAttention Commits | `https://github.com/thu-ml/SageAttention/commits/main.atom` | 20 |
| Cache-DiT Releases | `https://github.com/vipshop/cache-dit/releases.atom` | 10 |
| ggml CUDA / HIP Commits | `https://github.com/ggml-org/llama.cpp/commits/master/ggml/src/ggml-cuda.atom` | 20 |
| ggml SYCL Commits | `https://github.com/ggml-org/llama.cpp/commits/master/ggml/src/ggml-sycl.atom` | 20 |

> 2026-12-20 新增這 5 個，加上 DirectX Developer Blog、Chips and Cheese（§1.3.5）與 StorageReview（§1.3.6）。原因：讀者的工作在影像與影片模型底下的引擎層，但到 2026-12-20 為止的 20 份報告共 1,146 則，提到 SYCL 的只有 7 則、Wan 6 則，提到 agent 的有 164 則。
>
> 同日實測的更新量：LightX2V 14 天 38 個 commit（提交），SageAttention 30 天 6 個，Cache-DiT 30 天 10 個 release（發行版，一半是 `+cu13` 安裝檔）。llama.cpp 整個 repo 14 天有 523 個 commit，所以只追 CUDA（同時是 HIP 的來源）與 SYCL 兩個後端目錄的 commit feed。
>
> 標題看不出做法的項目（文件、測試、重構、編譯警告、安裝檔重包）由 `blockFilterEntryRules` 在 Miniflux 抓取時濾掉，規則用真實標題寫成測試，放在 `tests/sources-registry.test.js`。
>
> 評估後不收：`ROCm/rocm-libraries`（14 天 601 個 commit）、`intel/llvm` releases（多半是每日建置標籤），以及 Wan2.2、LTX-2、ComfyUI-WanVideoWrapper（到 2026-12-20 的 30 天內最多 1 個 commit，新模型由 `hf_trending` 涵蓋）。

#### 1.3.7b 影片生成（→ `tech.vendor` / `tech.models`）

| 名稱 | URL | 上限 |
|---|---|---|
| NVlabs Sana Commits | `https://github.com/NVlabs/Sana/commits/main.atom` | 20 |
| FastVideo Commits | `https://github.com/hao-ai-lab/FastVideo/commits/main.atom` | 20 |
| NVIDIA Cosmos Commits | `https://github.com/NVIDIA/Cosmos/commits/main.atom` | 20 |

> 2026-09-09 新增。觸發案例：NVIDIA SANA 團隊對 MiniMax H3 的 Sol Engine 加速工作（2026-09-08 發布）在隔日報告完全沒有——它不是 HF 模型、不是 trending repo、也沒上 NVIDIA Developer Blog，只以 GitHub Pages 形式 commit 進 `NVlabs/Sana`。**這就是為什麼這裡用 commit feed 而非 release feed**：影片生成的新技術往往以「研究頁上線」的形式出現，release feed 對它是靜音的。代價是 commit feed 較吵，2026-09-23 依實際訊噪比檢討是否退場。
>
> 兩者都用 commit feed 而非 release feed：FastVideo 約每季才 tag 一次 release（最後一筆 2026-06-04），但天天在 commit（最後一筆 2026-09-08）。
>
> **刻意不收 Lightricks/LTX-Video**：release feed 停在 2024-12、commit feed 停在 2026-01，repo 已停擺；LTX 開發轉往 HuggingFace，而 `hf_trending` 已經接得到（LTX-2.5 就在 2026-09-09 的報告裡）。接一個永遠不會響的 feed 比不接更糟——它會給人已經涵蓋了的錯覺。
>
> 自成 `video-generation` 分類（而非併入 `diffusion-research`），是為了讓每日的影片生成供給量可以單獨計數——兩週後要用這個數字決定問題出在來源還是 curator。
>
#### 1.3.8 市場情報（→ `market.ma` / `market.funding`）

| 名稱 | URL | 上限 |
|---|---|---|
| TechCrunch Venture | `https://techcrunch.com/category/venture/feed/` | 10 |
| Stratechery Articles | `https://stratechery.com/feed` | 5 |

#### 1.3.9 政策法規

目前沒有來源。Lawfare 與國科會 NSTC（`https://www.nstc.gov.tw/nstc/rss/news.xml`）都在 2026-11-28 移除：國科會的 feed 大多是徵才與行政公告，61 份報告（2026-09-20 到 2026-11-28）一則都沒被選用。

#### 1.3.10 台灣媒體（→ `market.taiwan`）

| 名稱 | URL | 上限 |
|---|---|---|
| TechNews | `https://technews.tw/feed/` | 10 |
| Inside | `https://www.inside.com.tw/feed/rss` | 10 |
| TechOrange | `https://techorange.com/feed/` | 8 |
| EE Times Taiwan | `https://www.eettaiwan.com/feed/` | 10 |
| 鉅亨網科技 | `https://news.cnyes.com/rss/v1/news/category/tech` | 10 |
| 經濟日報產業 | `https://money.udn.com/rssfeed/news/1001/5591?ch=money` | 10 |
| T客邦 | `https://feeds.feedburner.com/techbang` | 8 |

> TechNews、經濟日報產業、T客邦這三個 feed 在 collect 階段會先用標題關鍵字過濾（registry 的 `headlineFilter: true`）：標題要含有 `themes/ai-builder/interests.yaml` 裡任一個未關閉的 interest（這份報告追蹤的主題，一個主題一筆，`level` 不是 `off` 就算未關閉）的 `headlines` 詞（AI、半導體、記憶體與儲存、伺服器，以及列在裡面的公司名），這則才會送到 curator。三個 feed 每天各約 77、87、17 則，61 份報告（2026-09-20 到 2026-11-28）裡 curator 選用的比例是 3.0%、3.1%、2.0%；拿同一段期間 Miniflux 存下的 11,281 個標題來量，curator 實際選用過的 328 則裡有 323 則通過過濾（5 則會被擋掉），三個 feed 送進來的標題則分別少掉 43.0%、60.0%、44.5%。要調整過濾範圍就改 `interests.yaml` 的 `headlines`，不用改程式。每次 collect 各來源送進來、留下、丟掉的則數記在 `metadata.json` 的 `headline_filter`。
>
> DIGITIMES 已於 2026-05-25 移除：其 RSS 端點 404、且網站封鎖爬蟲，每次抓取皆 0 筆。Inside 改用 native feed（舊 feedburner 端點失效）。

#### 1.3.11 MOPS 重大訊息（→ `market.taiwan`）

官方公開資訊觀測站重大訊息，依掛牌別分兩個 OpenAPI（欄位名不同，由 `mops-twse-openapi` provider 抓取後合併）：

| 掛牌別 | OpenAPI |
|---|---|
| 上市 TWSE | `https://openapi.twse.com.tw/v1/opendata/t187ap04_L` |
| 上櫃 TPEx | `https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap04_O` |

追蹤清單（群聯 8299 生態系；8299 / 3260 威剛 / 5274 信驊 為上櫃，故 TWSE-only 抓取會漏掉，需 TPEx）：

- **記憶體 / 控制 IC / 模組**：8299 群聯、2337 旺宏、2344 華邦電、2408 南亞科、3260 威剛、4967 十銓、8271 宇瞻、2451 創見
- **aiDAPTIV+ 夥伴與 AI server / PC**：2376 技嘉、3515 華擎、2395 研華、6166 凌華、2377 微星、2357 華碩、2353 宏碁、6669 緯穎、2382 廣達、3231 緯創、2356 英業達
- **晶圓 / 封測 / server 晶片**：2330 台積電、3711 日月光、2454 聯發科、5274 信驊

---

## 2. `github-trending` — GitHub 趨勢頁

| 來源 | URL | 機制 |
|---|---|---|
| GitHub Trending | `https://github.com/trending` | cheerio 解析 HTML（通常 25 個 repo），逐一以 Octokit `repos.get` 補上 stars / language / description / README excerpt |

無分類細項，全部交給新發現分頁的評分流程（`src/lib/build-discoveries.js`）。

---

## 3. `github-search` — 依 topic 搜尋（新近 30 天）

使用 Octokit `search.repos`，query 形式為：

```
topic:<TOPIC> stars:>40 created:>30daysAgo
```

每個 topic 查一次、最多取 100 筆，同一個 owner 最多留 2 筆，再取前 25 筆（參數皆定義於 `github-search-api.js`），結果交給新發現分頁的評分流程。

Topics 由 `themes/ai-builder/interests.yaml`（interest-subscription registry）管理，每個 topic 設定 `level: core | rotating | off` 及對應的 `github:` 搜尋詞。`core` topics 每天全數查詢；`rotating` topics 依日期輪流（round-robin，每天 `rotation.rotating_per_day` 個，每個 topic 被查到的天數相同），避免每日 query 量過大又能維持新鮮度覆蓋。請直接查閱該檔取得完整的 topic 清單。

---

## 4. `github-developers` — 觀察 Top Developer 新 repo

使用 Octokit `search.users`，再批次取每位使用者最近 72 小時內建立的 repo。

| 區域 | Query 條件 | 取樣上限 |
|---|---|---|
| Global | `followers:>1000` | 100 名開發者 |
| Taiwan | `location:taiwan OR location:taipei` 且 `followers:>50` | 50 名開發者 |

新 repo 視窗：72 小時（`themes/ai-builder/sources.yaml` → `github_developers.new_repo_window_hours`）。輸出對應到報告中的 `dev_watch.taiwan` / `dev_watch.global`。

每位開發者取**最新的非 fork repo**：掃最新 5 筆（與只取 1 筆是同一次 listing 呼叫）後挑第一個非 fork。fork 在 funnel 的 `freeGates` 一律被擋，但過去只看最新 1 筆時，開頭的 fork 會成為該開發者唯一被看到的 repo，把真正的新作品蓋掉。

---

## 5. Theme overlay：Phison aiDAPTIV+

`themes/ai-builder/sources.yaml` → `phison_overlay`（`enabled: true`）會「附加」到預設來源之上（不取代）。原本的多 lens 機制（`config.json.lenses[].sources_overlay`）已移除；Phison 相關來源改以 theme 層級的 overlay 提供，對 `ai-builder` theme 永遠啟用：

### 5.1 額外 RSS 來源

| 名稱 | URL | 分類 | 上限 |
|---|---|---|---|
| Phison Blog | `https://phisonblog.com/feed/` | phison-vendor | 10 |
| vLLM Releases | `https://github.com/vllm-project/vllm/releases.atom` | kv-cache-research | 10 |
| LMCache Releases | `https://github.com/LMCache/LMCache/releases.atom` | kv-cache-research | 10 |
| SK Hynix News | `https://news.skhynix.com/feed/` | ssd-vendor | 10 |
| BlocksAndFiles | `https://www.blocksandfiles.com/?lab_viewport=rss` | ssd-vendor | 10 |

> vLLM 與 LMCache 自 2026-12-20 起只收正式版：rc（候選版）、每日建置（nightly）與各平台安裝檔由 `sources.yaml` 裡的 `blockFilterEntryRules` 濾掉。在那之前，LMCache 的一個 rc 版本會以多則項目連續出現在日報裡。

### 5.2 額外 GitHub Topics

`phison_overlay.github_topics.topics`，附加到 §3 的 core/rotating topic 之上：

- `kv-cache`
- `local-llm`
- `on-device-ai`
- `llm-app`

---

## 6. Leaderboards — 評測排行榜（event-driven）

排行榜由 `src/fetchers/providers/leaderboards-parsers/` 下各 parser 抓取，結果存入 `data/staging/` 並與 `data/leaderboard-snapshots.json`（跨日快照帳本）做 diff。**只有新模型進入前 5 名，或前 10 名內有名次變動時才輸出項目**（event-driven）；若與上一份已發布報告的快照相同，該排行榜靜默，不佔 `tech.benchmarks` 欄位。快照帳本由 Stage 4 commit 至 `data` branch，CI 於建構時 hydrate，生命週期與 `data/star-history.json` 相同。

| 名稱 | URL | 說明 |
|---|---|---|
| BFCL | `https://gorilla.cs.berkeley.edu/leaderboard.html` | Berkeley Function-Calling Leaderboard；靜默參考（僅在排名異動時輸出） |
| LMArena | `https://lmarena.ai/leaderboard` | Chatbot Arena ELO 排行（crowd-sourced）；資料讀官方 HF dataset `lmarena-ai/leaderboard-dataset` 的 `overall` 類別 |
| SWE-bench-Live | `https://swe-bench-live.github.io/` | 持續更新的 SWE-bench 子集；`verified` 與 `lite` 兩組中取最新一筆提交較新的那組來排名 |
| GPQA Diamond (Epoch) | `https://epoch.ai/benchmarks/gpqa-diamond` | 博士級科學問答 |
| tau2-bench | `https://taubench.com/` | Tool-use agent 基準測試 |
| GAIA | `https://huggingface.co/spaces/gaia-benchmark/leaderboard` | General AI Assistants，via parquet decode（`hyparquet`） |
| Artificial Analysis Intelligence Index | `https://artificialanalysis.ai/` | 綜合模型評比指數；需 `AA_API_KEY`，fail-soft（無 key 時靜默跳過） |

> **已移除的排行榜**：OCRBench（HF CSV 約 1 年未更新，現為 HTML-only）、Aider Polyglot（從未上線）、SWE-bench main board（JSON 資料約 4 個月未更新）、HLE (Epoch)（2026-11-28 移除：Epoch 的 ECI CSV 當天實測有 57 個 benchmark，其中已沒有 `HLE`；同一份檔案裡 `GPQA diamond` 仍有 181 列）。

---

## 同步檢核

執行下列指令可一次比對 `themes/$ACTIVE_THEME/sources.yaml`（預設 `ai-builder`）與本文件是否同步（包含 `phison_overlay`）：

```bash
npm run check:sources
```

- 通過：輸出 `OK — all N sources from themes/ai-builder/sources.yaml present in docs/data-sources.md`，退出碼 0。
- 漂移：列出 sources.yaml 內存在但本文件未提到的每一個 `topic` / 區域 / overlay 來源，退出碼 1。
- 邏輯實作見 [`scripts/check-data-sources.mjs`](../scripts/check-data-sources.mjs)。腳本只檢「sources.yaml → doc」單向漂移，因為本文件含大量自由文字，反向比對誤判率太高；如果你「刪除來源」，請手動同步移除本文件對應段落。

修補本文件後，把上方的 **Last verified** 日期更新成當天。

---

## 鑑識備忘

- **抓取頻率**：所有來源每天 07:00 Asia/Taipei 抓一次（Hermes cron）。
- **失敗容忍度**：所有來源由 `src/fetchers/run-all.js` 同層級 parallel 執行，每個來源各自走 provider chain（`run-chain.js` 逐級遞補）；`src/collect.js` 傳入 `minHealthy = ceil(來源數 / 3)`，低於此值才視為整體失敗。單一來源失敗只會被記進 `metadata.degraded`，不中斷整個 collect。
- **GitHub API quota**：所有 GitHub fetcher 共用同一 `GITHUB_TOKEN`；`github-search` 走 search API 限制（已驗證 30 req/min），`github-developers` 對 README enrichment 用 5-batch 控速以避開 secondary rate limit。
- **數量**：抓取後經 `src/lib/condense.js` 壓到每來源 ≤8500 tokens，再交給 Stage 2 的 `claude -p` 分析。
