---
latestModelInfo:
  model: gpt-6-astra
---

# Using GPT-6

> For the complete documentation index, see [llms.txt](/llms.txt). Markdown versions of documentation pages are available by appending `.md` to the page URL.

<a id="gpt-6-astra-gpt-6-astra"></a>
<a id="gpt-61-sol"></a>

Use GPT-6 Astra for the heaviest planning work, GPT-6.1 Sol for routine coding
at lower cost, or GPT-6 Luna for small, high-volume tasks.

<a id="gpt-6-astra-what-is-new" className="scroll-mt-[110px]"></a>

## What's new

- **Async tool calling:** Supported models keep working while a tool runs.

## Limitations

- GPT-6 Astra and GPT-6.1 Sol do not support the `none` reasoning effort; GPT-6 Luna does.
- Fast mode is not available for every model.

<a id="prompting-best-practices" className="scroll-mt-[110px]"></a>

## Prompting best practices

Start from the prompts below and evaluate them on your own tasks.

### Migration notes

Review the settings below before you switch models.

### Update API and model parameters

Set `model` to `gpt-6-astra`, `gpt-6.1-sol`, or `gpt-6-luna`, then review the checks below.

```text
# set the effort per request
reasoning.effort = "low"
```

- **Reasoning effort:** Keep your current effort where it is supported; use `low` instead of `none`.
- **Tool calling:** Use the Responses API for tools.
