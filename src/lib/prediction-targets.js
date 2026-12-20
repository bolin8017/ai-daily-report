// What a prediction's text says can be looked up: GitHub repos / Hugging Face
// models it names, and leaderboards whose ranking the pipeline records. Pure
// and text-only, because two stages must agree on it: selectDue (predictions.js)
// offers the checkable predictions first in Stage 2.5 and again in Stage 4, and
// prediction-evidence.js looks the same targets up.

// Projects the predictions call by bare name, lowercased. Listed by hand, not
// derived from the feed registry: dropping a feed must not make its pending
// predictions uncheckable, and a name that is also a common word or a platform
// ("ROCm", "Cosmos") must not match.
const REPO_BY_NAME = new Map([
  ['vllm', 'vllm-project/vllm'],
  ['lmcache', 'LMCache/LMCache'],
  ['sglang', 'sgl-project/sglang'],
  ['llama.cpp', 'ggml-org/llama.cpp'],
  ['stable-diffusion.cpp', 'leejet/stable-diffusion.cpp'],
  ['diffusers', 'huggingface/diffusers'],
  ['comfyui', 'Comfy-Org/ComfyUI'],
  ['fastvideo', 'hao-ai-lab/FastVideo'],
  ['openvino', 'openvinotoolkit/openvino'],
]);

// Ledger key (data/leaderboard-snapshots.json) of each board, by its names.
export const BOARDS = {
  'lmarena-hf': /lmarena|chatbot arena/i,
  'artificial-analysis': /artificial analysis/i,
  tau2: /tau2/i,
  gaia: /\bgaia\b/i,
  'swebench-live-v2': /swe-?bench[- ]live/i,
  'epoch-gpqa': /gpqa/i,
  bfcl: /\bbfcl\b/i,
};

// owner/name, not part of a longer path or url. A slug with no lowercase letter
// is an abbreviation pair (CI/CD, AI/LLM), not a repo.
const SLUG_RE = /(?<![\w./-])[A-Za-z0-9][\w-]*\/[A-Za-z0-9][\w.-]*\w(?![\w/])/g;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {string} text a prediction's text
 * @returns {{slugs: string[], boards: string[]}}
 */
export function evidenceTargets(text) {
  const slugs = new Set((text.match(SLUG_RE) ?? []).filter((s) => /[a-z]/.test(s)));
  const rest = text.replace(SLUG_RE, ' ');
  for (const [name, repo] of REPO_BY_NAME) {
    if (new RegExp(`(?<![\\w.-])${escapeRe(name)}(?![\\w-])`, 'i').test(rest)) slugs.add(repo);
  }
  const boards = Object.keys(BOARDS).filter((key) => BOARDS[key].test(text));
  return { slugs: [...slugs], boards };
}

export function isCheckable(text) {
  const { slugs, boards } = evidenceTargets(text);
  return slugs.length > 0 || boards.length > 0;
}
