# Gemini thinking

[Gemini models](/docs/models) use a "thinking process" that improves their reasoning on complex tasks.

## Thought summaries  {% id="summaries" %}

Summaries are optional and off by default.

## Controlling thinking  {% id="thinking-levels" %}

Gemini models adjust their reasoning effort to the request. Set the `thinking_level` parameter to steer it.

| Model | Default Thinking | Levels Supported |
| --- | --- | --- |
| gemini-4-carbon | On (medium) | low, medium, high |
| gemini-4-neon | On (high) | low, medium, high, xhigh |

### Understanding thinking levels  {% id="understanding-thinking-levels" %}

The `thinking_level` is the main control over quality, latency, and token use.

| Thinking level | Token use | When to use |
| :--- | :--- | :--- |
| `low` | Fewest tokens, lowest latency | Fast chat and high-throughput processing. |
| `high` | Balanced intelligence and speed | The default for most tasks, including complex coding. |
| `xhigh` | Most tokens, deepest reasoning | Reserve for hard, multi-step coding and agentic problems where `high` falls short. |

{% tabs %}
  {% tab label="Python" %}
  ```python
  # pick a level per request
  config = {"thinking_level": "xhigh"}
  ```
  {% /tab %}
{% /tabs %}

## Best practices  {% id="best-practices" %}

Use thinking models efficiently by following these guidelines.

- **Simple tasks**: Use a low level for fact retrieval or classification.
- **Complex tasks**: Use a high level for advanced coding or multi-step planning.

## What's next  {% id="whats-next" %}

- [Text generation](/docs/text-generation): Basic text responses
