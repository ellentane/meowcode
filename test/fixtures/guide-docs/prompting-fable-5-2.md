---
title: Prompting Claude Fable 5.2
url: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2
description: "Prompting patterns specific to Claude Fable 5.2."
---

This guide covers the prompting patterns specific to Claude Fable 5.2.

## Use effort to control thinking

Start at `high`, the default for Claude Fable 5.2 on the Claude API. Depending on the use case, you might move effort up or down, testing against your own evals.

## Prevent early stopping in long agent prompts

If the model stops before the work is done, tell it to keep going until every item on the list is finished.
