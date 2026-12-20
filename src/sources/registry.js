import { hnChain, rssWithCloudFallback } from './presets.js';

// `headlineFilter: true` opts the source into the Stage 1 headline pre-filter
// (src/lib/headline-filter.js): only items whose title contains a `headlines`
// term from the theme's interests.yaml reach the curators.
function rss(id, label, category, url, { headlineFilter, ...extras } = {}) {
  return {
    id,
    label,
    category,
    itemType: 'rss-post',
    ...(headlineFilter ? { headlineFilter: true } : {}),
    chain: rssWithCloudFallback({ url, sourceName: id, category, ...extras }),
  };
}

export default [
  // === Community feeds (5) ===
  {
    id: 'hackernews',
    label: 'Hacker News',
    category: 'community',
    itemType: 'hn-story',
    threshold: 10,
    chain: hnChain({ list: 'topstories', route: '/hackernews/index' }),
    enrich: ['hn-algolia'],
  },
  {
    id: 'hackernews-show',
    label: 'Show HN',
    category: 'community',
    itemType: 'hn-story',
    threshold: 5,
    chain: hnChain({ list: 'showstories', route: '/hackernews/show' }),
    enrich: ['hn-algolia'],
  },
  {
    id: 'dev-to-top',
    label: 'Dev.to Top',
    category: 'community',
    itemType: 'rss-post',
    chain: [
      {
        provider: 'rsshub',
        config: { route: '/dev.to/top/week', sourceName: 'dev-to-top', category: 'community' },
      },
      {
        provider: 'jina-reader',
        config: { url: 'https://dev.to/top/week', sourceName: 'dev-to-top', category: 'community' },
      },
      {
        provider: 'firecrawl',
        config: { url: 'https://dev.to/top/week', sourceName: 'dev-to-top', category: 'community' },
      },
    ],
  },
  {
    id: 'lobsters',
    label: 'Lobsters',
    category: 'community',
    itemType: 'rss-post',
    chain: [
      { provider: 'lobsters-json', config: { url: 'https://lobste.rs/hottest.json' } },
      {
        provider: 'jina-reader',
        config: { url: 'https://lobste.rs/', sourceName: 'lobsters', category: 'community' },
      },
      {
        provider: 'firecrawl',
        config: { url: 'https://lobste.rs/', sourceName: 'lobsters', category: 'community' },
      },
    ],
  },
  rss('changelog', 'Changelog', 'community', 'https://changelog.com/feed'),

  // === AI 部落格 (8) ===
  rss(
    'simon-willison',
    'Simon Willison',
    'AI 部落格',
    'https://simonwillison.net/atom/everything/',
    {
      homepageUrl: 'https://simonwillison.net/',
    },
  ),
  rss('gary-marcus', 'Gary Marcus', 'AI 部落格', 'https://garymarcus.substack.com/feed', {
    homepageUrl: 'https://garymarcus.substack.com/',
  }),
  rss('karpathy', 'Karpathy', 'AI 部落格', 'https://karpathy.substack.com/feed', {
    homepageUrl: 'https://karpathy.substack.com/',
  }),
  rss('eugene-yan', 'Eugene Yan', 'AI 部落格', 'https://eugeneyan.com/rss/', {
    homepageUrl: 'https://eugeneyan.com/',
  }),
  rss('hamel-husain', 'Hamel Husain', 'AI 部落格', 'https://hamel.dev/index.xml', {
    homepageUrl: 'https://hamel.dev/',
  }),
  rss('lilian-weng', 'Lilian Weng', 'AI 部落格', 'https://lilianweng.github.io/index.xml', {
    homepageUrl: 'https://lilianweng.github.io/',
  }),
  rss(
    'sebastian-raschka',
    'Sebastian Raschka',
    'AI 部落格',
    'https://magazine.sebastianraschka.com/feed',
    {
      homepageUrl: 'https://magazine.sebastianraschka.com/',
    },
  ),
  rss('latent-space', 'Latent Space', 'AI 部落格', 'https://www.latent.space/feed', {
    homepageUrl: 'https://www.latent.space/',
  }),

  // === AI 公司 / 系統 (4) ===
  {
    id: 'anthropic-news',
    label: 'Anthropic News',
    category: 'AI 公司',
    itemType: 'rss-post',
    chain: [
      {
        provider: 'rsshub',
        config: { route: '/anthropic/news', sourceName: 'anthropic-news', category: 'AI 公司' },
      },
      ...rssWithCloudFallback({
        url: 'https://www.anthropic.com/news',
        sourceName: 'anthropic-news',
        category: 'AI 公司',
        homepageUrl: 'https://www.anthropic.com/news',
      }).slice(1),
    ],
  },
  rss(
    'google-ai-blog',
    'Google AI Blog',
    'AI 公司',
    'https://blog.google/innovation-and-ai/technology/ai/rss/',
    {
      homepageUrl: 'https://blog.google/technology/ai/',
    },
  ),
  rss('openai', 'OpenAI', '大廠技術', 'https://openai.com/news/rss.xml', {
    homepageUrl: 'https://openai.com/news/',
  }),
  rss(
    'microsoft-research-ai',
    'Microsoft Research AI',
    '大廠技術',
    'https://www.microsoft.com/en-us/research/feed/',
    {
      homepageUrl: 'https://www.microsoft.com/en-us/research/',
    },
  ),
  rss(
    'aws-ml-blog',
    'AWS ML Blog',
    '大廠技術',
    'https://aws.amazon.com/blogs/machine-learning/feed/',
    {
      homepageUrl: 'https://aws.amazon.com/blogs/machine-learning/',
    },
  ),
  rss(
    'nvidia-developer-blog',
    'NVIDIA Developer Blog',
    '大廠技術',
    'https://developer.nvidia.com/blog/feed',
    {
      homepageUrl: 'https://developer.nvidia.com/blog/',
    },
  ),
  rss('meta-research', 'Meta Research', '大廠技術', 'https://research.facebook.com/feed', {
    homepageUrl: 'https://research.facebook.com/',
  }),
  // samsung-semiconductor removed 2026-11-28: the feed is Samsung's general
  // consumer newsroom (Galaxy, SmartThings), not a semiconductor feed; 1 pick
  // in 61 reports. The Samsung memory items those reports did carry came from
  // the Taiwan media feeds (technews-tw, money-udn-tech, techbang).
  rss(
    'blocksandfiles',
    'BlocksAndFiles',
    'aidaptiv',
    'https://www.blocksandfiles.com/?lab_viewport=rss',
    {
      homepageUrl: 'https://blocksandfiles.com/',
    },
  ),
  rss(
    'vllm-releases',
    'vLLM Releases',
    'aidaptiv',
    'https://github.com/vllm-project/vllm/releases.atom',
    {
      homepageUrl: 'https://github.com/vllm-project/vllm/releases',
    },
  ),
  rss(
    'lmcache-releases',
    'LMCache Releases',
    'aidaptiv',
    'https://github.com/LMCache/LMCache/releases.atom',
    {
      homepageUrl: 'https://github.com/LMCache/LMCache/releases',
    },
  ),
  rss(
    'aidaptiv-phison-releases',
    'aiDAPTIV-Phison Releases',
    'aidaptiv',
    'https://github.com/aiDAPTIV-Phison/aiDAPTIV/releases.atom',
    {
      homepageUrl: 'https://github.com/aiDAPTIV-Phison/aiDAPTIV/releases',
    },
  ),

  // === 圖像生成 / Diffusion (2) — operator's main work since 2026-07 ===
  rss(
    'diffusers-releases',
    'Diffusers Releases',
    'diffusion-research',
    'https://github.com/huggingface/diffusers/releases.atom',
    {
      homepageUrl: 'https://github.com/huggingface/diffusers/releases',
    },
  ),
  rss(
    'comfyui-releases',
    'ComfyUI Releases',
    'diffusion-research',
    'https://github.com/Comfy-Org/ComfyUI/releases.atom',
    {
      homepageUrl: 'https://github.com/Comfy-Org/ComfyUI/releases',
    },
  ),
  rss('comfy-blog', 'ComfyUI Blog', 'diffusion-research', 'https://blog.comfy.org/feed', {
    homepageUrl: 'https://blog.comfy.org/',
  }),
  // Commits, not releases: sdcpp tags rolling nightlies whose entries carry an
  // opaque title ("master-843-462d675") and an empty body — six a day of pure
  // noise. The commit stream is where the substance is.
  rss(
    'sdcpp-commits',
    'stable-diffusion.cpp Commits',
    'diffusion-research',
    'https://github.com/leejet/stable-diffusion.cpp/commits/master.atom',
    {
      homepageUrl: 'https://github.com/leejet/stable-diffusion.cpp',
    },
  ), // Blogs, measured 2026-11-28 (all HTTP 200): sander.ai 10 entries, newest post
  // 2026-08-24 (a few posts a year, but the ones that explain how diffusion
  // models work); blog.fal.ai 7 entries, newest 2026-10-20 (serving and
  // inference engineering for image/video models); stable-diffusion-art.com 10
  // entries, newest 2026-11-19 (hands-on workflow tutorials).
  // stable-diffusion-art.com's robots.txt answers a Cloudflare challenge (403)
  // from this host, so it cannot be read; the feed itself answers 200 to the
  // default and the Miniflux user agent, and nothing disallows it explicitly.
  rss('sander-dieleman', 'Sander Dieleman', 'diffusion-research', 'https://sander.ai/feed.xml', {
    homepageUrl: 'https://sander.ai/',
  }),
  rss('fal-blog', 'fal Blog', 'diffusion-research', 'https://blog.fal.ai/rss/', {
    homepageUrl: 'https://blog.fal.ai/',
  }),
  rss(
    'stable-diffusion-art',
    'Stable Diffusion Art',
    'diffusion-research',
    'https://stable-diffusion-art.com/feed/',
    {
      homepageUrl: 'https://stable-diffusion-art.com/',
    },
  ),

  // GitHub Discussions of the two local-diffusion runtimes: the practitioner
  // channel left after r/StableDiffusion was retired (2026-11-28). Measured
  // 2026-11-28: HTTP 200, 25 entries (the Atom cap), ~0.5 new per day each.
  // The `discussions_q=sort:date_created` query string is required: without it
  // the feed is ordered by last activity, not by when a thread was opened.
  // No title filter: help requests and measurements share the feed and there is
  // no measured basis for a rule, so the tech curator prompt does the picking.
  rss(
    'comfyui-discussions',
    'ComfyUI Discussions',
    'diffusion-research',
    'https://github.com/Comfy-Org/ComfyUI/discussions.atom?discussions_q=sort%3Adate_created',
    {
      homepageUrl: 'https://github.com/Comfy-Org/ComfyUI/discussions',
    },
  ),
  rss(
    'sdcpp-discussions',
    'stable-diffusion.cpp Discussions',
    'diffusion-research',
    'https://github.com/leejet/stable-diffusion.cpp/discussions.atom?discussions_q=sort%3Adate_created',
    {
      homepageUrl: 'https://github.com/leejet/stable-diffusion.cpp/discussions',
    },
  ),

  // === Video generation (2) ===
  // Both feeds here watch commits, not releases, because that is where a
  // video-gen technique actually lands. NVIDIA's Sol Engine work on MiniMax H3
  // (2026-09-08) exists only under NVlabs/Sana/Sol-Engine/ as committed GitHub
  // Pages, and FastVideo tags a release about quarterly while committing daily.
  // A releases feed on either repo would have stayed silent, so both accept the
  // extra noise as the price of seeing the technique at all.
  //
  // Lightricks/LTX-Video is deliberately absent: its releases feed stopped in
  // 2024-12 and its commits in 2026-01. LTX development moved to HuggingFace,
  // where hf_trending already reaches it (LTX-2.5 made the 2026-09-09 brief).
  rss(
    'nvlabs-sana-commits',
    'NVlabs Sana Commits',
    'video-generation',
    'https://github.com/NVlabs/Sana/commits/main.atom',
    {
      homepageUrl: 'https://github.com/NVlabs/Sana',
    },
  ),
  // FastVideo tags every commit title with a bracket prefix. Measured
  // 2026-09-29 on the last 100 commits: [bugfix] 30, [perf] 24, [feat] 18,
  // [docs] 9, [kernel] 4, [refactor] 3, [misc] 3, [ci] 3, [chore] 2, none 4.
  // A blocklist rather than an allowlist of [feat]/[perf]/[kernel], because the
  // unprefixed and [misc] titles include real features ("Add H3 support into
  // Dreamverse", "[misc] ... H3 Ref2V support"). The rule drops 48 of the 100
  // (fixes, docs, CI, chores, refactors, merge commits) and keeps 52. Miniflux
  // applies it when it fetches, so the tech curator never sees the dropped ones.
  rss(
    'fastvideo-commits',
    'FastVideo Commits',
    'video-generation',
    'https://github.com/hao-ai-lab/FastVideo/commits/main.atom',
    {
      homepageUrl: 'https://github.com/hao-ai-lab/FastVideo',
      blockFilterEntryRules:
        'EntryTitle=(?i)^\\s*(\\[(bugfix|fix|ci|docs|test|tests|chore|refactor)\\]|merge )',
    },
  ),
  // NVIDIA's own video/world model line. cosmos-predict2.5 is deliberately not
  // here: it stopped in 2026-06 and its last commit is a redirect to Cosmos 3.
  rss(
    'nvidia-cosmos-commits',
    'NVIDIA Cosmos Commits',
    'video-generation',
    'https://github.com/NVIDIA/Cosmos/commits/main.atom',
    {
      homepageUrl: 'https://github.com/NVIDIA/Cosmos',
    },
  ),

  // === Engine layer: kernels, attention, quantization, step caching (5) ===
  // Where a diffusion inference engine's speed and memory work lands first. All
  // are commit or release feeds; block rules drop titles that cannot carry a
  // mechanism. Measured 2026-12-20: LightX2V 38 commits in 14 days (H3, FP8,
  // RDNA4 and Intel XPU work), SageAttention 6 in 30 days, cache-dit 10 release
  // entries in 30 days, half of them "+cu13" wheel builds.
  rss(
    'lightx2v-commits',
    'LightX2V Commits',
    'video-generation',
    'https://github.com/ModelTC/LightX2V/commits/main.atom',
    {
      homepageUrl: 'https://github.com/ModelTC/LightX2V',
      blockFilterEntryRules:
        'EntryTitle=(?i)^\\s*((docs|blog|refactor|skills|chore|ci|tests?)\\b|remove |update (developers|contribut))|readme',
    },
  ),
  rss(
    'sageattention-commits',
    'SageAttention Commits',
    'diffusion-research',
    'https://github.com/thu-ml/SageAttention/commits/main.atom',
    {
      homepageUrl: 'https://github.com/thu-ml/SageAttention',
      blockFilterEntryRules: 'EntryTitle=(?i)^\\s*(merge |docs\\b)|readme|rever(t|sion)',
    },
  ),
  rss(
    'cache-dit-releases',
    'Cache-DiT Releases',
    'diffusion-research',
    'https://github.com/vipshop/cache-dit/releases.atom',
    {
      homepageUrl: 'https://github.com/vipshop/cache-dit/releases',
      blockFilterEntryRules: 'EntryTitle=\\+cu\\d',
    },
  ),
  // llama.cpp commits ~37 times a day; these path feeds carry only the two GPU
  // backend directories (the CUDA one is also the HIP source), about 5 and 3 a
  // day. Same ggml kernels stable-diffusion.cpp builds on.
  rss(
    'ggml-cuda-commits',
    'ggml CUDA / HIP Commits',
    'diffusion-research',
    'https://github.com/ggml-org/llama.cpp/commits/master/ggml/src/ggml-cuda.atom',
    {
      homepageUrl: 'https://github.com/ggml-org/llama.cpp/commits/master/ggml/src/ggml-cuda',
      blockFilterEntryRules:
        'EntryTitle=(?i)compiler warning|\\bwarnings\\b|\\but\\b|^\\s*(ci|docs|sync|release)\\b|^revert',
    },
  ),
  rss(
    'ggml-sycl-commits',
    'ggml SYCL Commits',
    'diffusion-research',
    'https://github.com/ggml-org/llama.cpp/commits/master/ggml/src/ggml-sycl.atom',
    {
      homepageUrl: 'https://github.com/ggml-org/llama.cpp/commits/master/ggml/src/ggml-sycl',
      blockFilterEntryRules:
        'EntryTitle=(?i)compiler warning|\\bwarnings\\b|\\but\\b|^\\s*(ci|docs|sync|release)\\b|^revert',
    },
  ),

  // === Storage hardware, storage I/O, GPU architecture (3) ===
  // DirectX covers DirectStorage and the Windows GPU runtime. StorageReview is
  // SSD and storage hardware reviews (~2 a day, server news included).
  rss(
    'directx-blog',
    'DirectX Developer Blog',
    '大廠技術',
    'https://devblogs.microsoft.com/directx/feed/',
    {
      homepageUrl: 'https://devblogs.microsoft.com/directx/',
    },
  ),
  rss('storagereview', 'StorageReview', 'aidaptiv', 'https://www.storagereview.com/feed', {
    homepageUrl: 'https://www.storagereview.com/',
  }),
  rss('chips-and-cheese', 'Chips and Cheese', '大廠技術', 'https://chipsandcheese.com/feed', {
    homepageUrl: 'https://chipsandcheese.com/',
  }),

  // === Accelerator vendors, image/video angle (4) ===
  // "Can my card run it, and how fast" — the half of vendor news a builder
  // acts on. These feeds are domain-general (they carry LLM and training news
  // too), so the tech curator's video-gen rule scopes them to items that bear
  // on image or video generation; the noise is the price of there being no
  // image/video-only feed from any of the three vendors.
  //
  // Two candidates were rejected on measured staleness, not on relevance:
  // intel/intel-extension-for-pytorch last shipped 2025-12, and NVIDIA's
  // generative-ai blog category duplicates nvidia-developer-blog above.
  rss(
    'trt-model-optimizer-releases',
    'TensorRT Model Optimizer Releases',
    '大廠技術',
    'https://github.com/NVIDIA/TensorRT-Model-Optimizer/releases.atom',
    {
      homepageUrl: 'https://github.com/NVIDIA/TensorRT-Model-Optimizer/releases',
    },
  ),
  rss(
    'openvino-releases',
    'OpenVINO Releases',
    '大廠技術',
    'https://github.com/openvinotoolkit/openvino/releases.atom',
    {
      homepageUrl: 'https://github.com/openvinotoolkit/openvino/releases',
    },
  ),
  rss('rocm-blog', 'AMD ROCm Blog', '大廠技術', 'https://rocm.blogs.amd.com/blog/atom.xml', {
    homepageUrl: 'https://rocm.blogs.amd.com/',
  }),
  // Quarterly and version-level, but the 500-char body the pipeline keeps is
  // the release-notes header — enough to answer "did a major ROCm ship".
  rss('rocm-releases', 'ROCm Releases', '大廠技術', 'https://github.com/ROCm/ROCm/releases.atom', {
    homepageUrl: 'https://github.com/ROCm/ROCm/releases',
  }),
  rss('phoronix', 'Phoronix', '系統/底層', 'https://www.phoronix.com/rss.php', {
    homepageUrl: 'https://www.phoronix.com/',
  }),
  rss('lwn', 'LWN', '系統/底層', 'https://lwn.net/headlines/rss', {
    homepageUrl: 'https://lwn.net/',
  }),

  // === 中文社群 + 台灣媒體 (10) ===
  rss('segmentfault', 'SegmentFault', '中文社群', 'https://segmentfault.com/feeds', {
    homepageUrl: 'https://segmentfault.com/',
  }),
  rss('oschina', 'OSChina', '中文社群', 'https://www.oschina.net/news/rss', {
    homepageUrl: 'https://www.oschina.net/news',
  }),
  rss('ithome', 'iThome', '中文社群', 'https://www.ithome.com.tw/rss', {
    homepageUrl: 'https://www.ithome.com.tw/',
  }),
  // Native INSIDE feed. The old feeds.feedburner.com/inside endpoint went dead
  // (empty / unrelated blog); the chain only recovered correct content via the
  // Jina scrape fallback. inside.com.tw/feed/rss is the real native feed.
  rss('inside', 'Inside', '台灣媒體', 'https://www.inside.com.tw/feed/rss', {
    homepageUrl: 'https://www.inside.com.tw/',
  }),
  rss('techorange', 'TechOrange', '台灣媒體', 'https://techorange.com/feed/', {
    homepageUrl: 'https://buzzorange.com/techorange/',
  }),
  // technews-tw, money-udn-tech and techbang are general news desks: ~77, ~87
  // and ~17 headlines a day, of which the curators picked 3.0%, 3.1% and 2.0%
  // over 61 reports (2026-09-20 → 2026-11-28). They are pre-filtered by
  // headline; on those reports the filter keeps 323 of the 328 picked items and
  // drops 43%, 60% and 44% of what the feeds delivered.
  rss('technews-tw', 'TechNews', '台灣媒體', 'https://technews.tw/feed/', {
    homepageUrl: 'https://technews.tw/',
    headlineFilter: true,
  }),
  // DIGITIMES dropped 2026-05-25: its RSS (/rss/all.xml) now 404s and the site
  // blocks scrapers, so the chain returned 0 items every run. Replaced by the
  // semiconductor/finance feeds below (verified live 2026-05-25).
  rss('eettaiwan', 'EE Times Taiwan', '台灣媒體', 'https://www.eettaiwan.com/feed/', {
    homepageUrl: 'https://www.eettaiwan.com/',
  }),
  rss('cnyes-tech', '鉅亨網科技', '台灣媒體', 'https://news.cnyes.com/rss/v1/news/category/tech', {
    homepageUrl: 'https://news.cnyes.com/',
  }),
  rss(
    'money-udn-tech',
    '經濟日報產業',
    '台灣媒體',
    'https://money.udn.com/rssfeed/news/1001/5591?ch=money',
    {
      homepageUrl: 'https://money.udn.com/money/cate/5591',
      headlineFilter: true,
    },
  ),
  rss('techbang', 'T客邦', '台灣媒體', 'https://feeds.feedburner.com/techbang', {
    homepageUrl: 'https://www.techbang.com/',
    headlineFilter: true,
  }),

  // === Market (2) ===
  rss(
    'techcrunch-venture',
    'TechCrunch Venture',
    'market',
    'https://techcrunch.com/category/venture/feed/',
    {
      homepageUrl: 'https://techcrunch.com/category/venture/',
    },
  ),
  rss('stratechery', 'Stratechery Articles', 'market', 'https://stratechery.com/feed', {
    homepageUrl: 'https://stratechery.com/',
  }),
  // lawfare removed 2026-11-28: US national-security / legal analysis fits no
  // market sub-group (ma / funding / taiwan); 0 picks in 30 reports.
  // nstc (國科會) removed 2026-11-28: mostly recruitment and administrative
  // notices; 0 picks in 61 reports.

  // === 論文 / Research (2) ===
  {
    id: 'hf-daily-papers',
    label: 'HuggingFace Daily Papers',
    category: '論文',
    itemType: 'arxiv-paper',
    chain: [
      { provider: 'rsshub', config: { route: '/huggingface/daily-papers' } },
      { provider: 'jina-reader', config: { url: 'https://huggingface.co/papers' } },
      { provider: 'firecrawl', config: { url: 'https://huggingface.co/papers' } },
    ],
  },
  {
    id: 'arxiv-cs-ai',
    label: 'Arxiv cs.LG + cs.CL',
    category: '論文',
    itemType: 'arxiv-paper',
    chain: [
      { provider: 'arxiv-rss', config: {} },
      { provider: 'jina-reader', config: { url: 'https://arxiv.org/list/cs.LG/recent' } },
    ],
  },

  // === GitHub (3) ===
  {
    id: 'github-trending',
    label: 'GitHub Trending',
    category: 'github',
    itemType: 'repo-card',
    chain: [
      { provider: 'github-trending-html', config: { url: 'https://github.com/trending' } },
      { provider: 'jina-reader', config: { url: 'https://github.com/trending' } },
      { provider: 'firecrawl', config: { url: 'https://github.com/trending' } },
    ],
  },
  {
    id: 'github-developers',
    label: 'GitHub Developers',
    category: 'github',
    itemType: 'repo-card',
    chain: [
      { provider: 'github-developers-api', config: {} },
      { provider: 'github-developers-html', config: {} },
    ],
  },
  {
    id: 'github-search-topics',
    label: 'GitHub Topic Search',
    category: 'github',
    itemType: 'repo-card',
    chain: [{ provider: 'github-search-api', config: {} }],
  },

  // === HF (1) ===
  {
    id: 'hf-trending',
    label: 'HuggingFace Trending',
    category: 'hf',
    itemType: 'hf-model',
    chain: [
      { provider: 'hf-trending-json', config: {} },
      { provider: 'jina-reader', config: { url: 'https://huggingface.co/models?sort=trending' } },
      { provider: 'firecrawl', config: { url: 'https://huggingface.co/models?sort=trending' } },
    ],
  },

  // === MOPS (1) — single-tier, no public fallback, low-frequency watchlist ===
  // threshold: 0 allows 0 items on weekends/holidays when markets are closed.
  // This is not a fetch failure; it's the normal state of a watchlist with no
  // disclosures that day. Without threshold:0, every weekend/holiday wrongly
  // marks mops as "degraded" in run-all (though telemetry correctly classifies
  // it as tier-0-healthy).
  {
    id: 'mops-disclosure',
    label: 'TWSE 重大訊息',
    category: 'taiwan-market',
    itemType: 'mops-disclosure',
    threshold: 0,
    chain: [{ provider: 'mops-twse-openapi', config: {} }],
  },

  // === Leaderboards (8) === threshold:0 because event-driven boards routinely emit 0 items when unchanged
  // Read each board's official machine-readable export (CSV / results JSON /
  // YAML), not the JS-rendered leaderboard HTML. mteb + pinchbench removed
  // 2026-05-25 (no stable precomputed-ranking source — see leaderboard-html.js).
  // ocrbench + aider + swebench removed 2026-06-15 (unreliable / low signal —
  // replaced incrementally by the leaderboard-redesign branch).
  // epoch-hle removed 2026-11-28: Epoch's ECI CSV no longer has an HLE benchmark.
  {
    id: 'leaderboard-bfcl',
    label: 'BFCL Leaderboard',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    chain: [{ provider: 'leaderboard-html', config: { parser: 'bfcl' } }],
  },
  {
    id: 'leaderboard-epoch-gpqa',
    label: 'GPQA Diamond (Epoch)',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    chain: [
      {
        provider: 'leaderboard-html',
        config: { parser: 'epoch', bench: 'epoch-gpqa', benchmark: 'GPQA diamond' },
      },
    ],
  },
  {
    id: 'leaderboard-lmarena',
    label: 'LMArena',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    // snapshot: re-based 2026-11-28 from a third-party mirror onto the official
    // HF dataset, whose model ids differ ("Gemini 4 Argon (High)" vs
    // "gemini-4-argon-high") — see cfg.snapshot in leaderboard-html.js.
    chain: [
      { provider: 'leaderboard-html', config: { parser: 'lmarena', snapshot: 'lmarena-hf' } },
    ],
  },
  {
    id: 'leaderboard-swebench-live',
    label: 'SWE-bench-Live',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    // snapshot: re-based 2026-11-28 — the stored ranking was the 2-row verified
    // set, the parser now ranks the live lite set (see cfg.snapshot in
    // leaderboard-html.js).
    chain: [
      {
        provider: 'leaderboard-html',
        config: { parser: 'swebench-live', snapshot: 'swebench-live-v2' },
      },
    ],
  },
  {
    id: 'leaderboard-tau2',
    label: 'tau2-bench',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    chain: [{ provider: 'leaderboard-html', config: { parser: 'tau2' } }],
  },
  {
    id: 'leaderboard-gaia',
    label: 'GAIA',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    chain: [{ provider: 'leaderboard-html', config: { parser: 'gaia' } }],
  },
  {
    id: 'leaderboard-artificial-analysis',
    label: 'Artificial Analysis Intelligence Index',
    category: 'leaderboard',
    itemType: 'leaderboard-entry',
    threshold: 0,
    chain: [{ provider: 'leaderboard-html', config: { parser: 'artificial-analysis' } }],
  },
];
