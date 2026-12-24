#!/usr/bin/env node
// Entry point of Graphify's opt-in UserPromptSubmit hook. See lib/hook.mjs and the README
// section "Prompt context (optional hook)". Off unless GRAPHIFY_PROMPT_CONTEXT=1.
import { main } from "./lib/hook.mjs";

main().catch(() => {
  process.exitCode = 0;
});
