// Hand-kept facts for foreign models: what no docs page or account list gives.
// meow-models.js merges these with the generated docs facts (meow-models-facts.js) and the
// account lists; nothing here makes a model exist except the fake provider's rows.

// One row per provider: names, the model family the texts the user reads call it by (null for
// the fake provider: no real family), sign-in command, the messages upstream shows, the id tag
// (`req-<tag>-...`, `msg-<tag>-...`), the plan line and usage link a plan-limit error ends
// with (null where the provider has none), the name of the model list, the command that shows it
// and the one that fetches it (/openai models does both; /gemini models needs --refresh).
export const PROVIDERS = {
  openai: {
    name: "OpenAI",
    family: "GPT",
    plan: "ChatGPT plan",
    login: "/openai login",
    signedOut: "GPT models need `/openai login`",
    signedOutAfterRefresh: "Signed out of ChatGPT: run `/openai login`",
    idTag: "oa",
    planLine: "Using ChatGPT plan",
    manageUsageUrl: "https://chatgpt.com/settings/usage",
    listName: "ChatGPT",
    modelsCommand: "/openai models",
    fetchCommand: "/openai models",
  },
  google: {
    name: "Google",
    family: "Gemini",
    plan: "Antigravity plan",
    login: "/gemini login",
    signedOut: "Gemini models need `/gemini login`",
    signedOutAfterRefresh: "Google refused the token, and refreshing it through agy didn't help: sign in again in agy, then retry.",
    idTag: "gg",
    planLine: "Using Antigravity plan",
    manageUsageUrl: null,
    listName: "Antigravity",
    modelsCommand: "/gemini models",
    fetchCommand: "/gemini models --refresh",
  },
  fake: {
    name: "Fake provider",
    family: null,
    plan: "test plan",
    login: null,
    signedOut: "Fake models need MEOWCODE_FAKE_PROVIDER",
    signedOutAfterRefresh: "Signed out of the fake provider",
    idTag: "fk",
    planLine: null,
    manageUsageUrl: null,
    listName: "fake",
    modelsCommand: null,
    fetchCommand: null,
  },
};

// Used only for fields neither a model's account-list row nor its docs facts give.
export const CONSERVATIVE = {
  openai: {
    contextWindow: 128000,
    maxOutput: 32000,
    imageInput: false,
    pdfInput: false,
    audioInput: false,
    videoInput: false,
    imageLimits: null,
    effortPerRequest: false,
    forcedToolChoice: true,
    parallelToolCalls: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    effortForm: "reasoning.effort",
  },
  // Live test #8, #9, #24 and #33: the suffixed id plus its thinkingLevel carries the effort, a
  // changed effort misses the cache, parallel calls work and toolConfig is ignored.
  google: {
    contextWindow: 128000,
    maxOutput: 32000,
    imageInput: false,
    pdfInput: false,
    audioInput: false,
    videoInput: false,
    imageLimits: null,
    effortPerRequest: false,
    forcedToolChoice: false,
    parallelToolCalls: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "high",
    effortForm: "suffix+thinkingLevel",
  },
};

// The plan-route window ceiling per provider (spec section 5): a docs window above it is cut to it, so a
// model added to the docs list later is capped without a row of its own. A listed row's window
// is the account's and is not cut; HAND_KEPT[id].contextCap overrides it for one id.
export const PLAN_CONTEXT_CAP = { openai: 272000 };

// Per-model extras, keyed by id: { contextCap?, knowledgeCutoff?, displayName? }.
// contextCap is the plan-route window ceiling. A row here never makes a model exist.
export const HAND_KEPT = {};

// The fake provider's models (test only; owned while MEOWCODE_FAKE_PROVIDER is set).
export const FAKE_MODELS = {
  "fake-sol": {
    provider: "fake",
    displayName: "Fake Sol",
    contextWindow: 200000,
    maxOutput: 32000,
    effortLevels: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    effortForm: "fake",
    effortPerRequest: true,
    imageInput: true,
    pdfInput: true,
    imageLimits: { maxWidth: 2048, maxHeight: 2048 },
    knowledgeCutoff: "January 2026",
    forcedToolChoice: true,
    parallelToolCalls: true,
    hasFacts: true,
  },
  "fake-luna": {
    provider: "fake",
    displayName: "Fake Luna",
    contextWindow: 100000,
    maxOutput: 16000,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "high",
    effortForm: "fake",
    effortPerRequest: false,
    imageInput: false,
    pdfInput: false,
    imageLimits: null,
    knowledgeCutoff: null,
    forcedToolChoice: true,
    parallelToolCalls: true,
    hasFacts: true,
  },
};
