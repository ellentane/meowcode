// A rebrand.js worker: tokenizes and rewrites one module per message (rewriteMany sends them).
// rebrand.js finishes loading (babel) asynchronously, and a message that arrives before the
// handler below exists is dropped: the worker says "ready" first and only then gets work.
import { rewriteWords } from "./rebrand.js";

self.onmessage = (e) => postMessage(rewriteWords(e.data.text, e.data.opts));
postMessage({ ready: true });
