# Gemini 4 Hydrogen

Gemini 4 Hydrogen (`gemini-4-hydrogen`) brings fast, low-cost reasoning to everyone, with speed and efficiency for routine coding and agentic workflows, featuring a unified 512K-token context window and long decode up to 512K tokens.

{% button href="https://example.invalid/prompts/new_chat?model=gemini-4-hydrogen" variant="ais" %}Try it{% /button %}

## gemini-4-hydrogen  {% id="gemini-4-hydrogen" %}

{% table variant="model" %}
  * Property
  * Description

  ---

  *     {% section class="model-property" %}
  {% icon name="id_card" /%}Model code

    {% /section %}

  * `gemini-4-hydrogen`

  ---

  *     {% section class="model-property" %}
  {% icon name="save" /%}Supported data types

    {% /section %}

  *     **Inputs** Text, Image, Video, Audio, and [Documents](/docs/document-processing) (PDF, Office)

    **Output** Text


  ---

  *     {% section class="model-property" %}
  {% icon name="token_auto" /%}Token limits{% sup %}[[*]](/docs/tokens){% /sup %}

    {% /section %}

  *     **Context window (unified input and output token limit)** 524,288

    **Max output** 32,768 (default synchronous) / up to 524,288 (with [long decode](/docs/long-decode))


  ---

  *     {% section class="model-property" %}
  {% icon name="handyman" /%}Capabilities

    {% /section %}

  *     {% section class="three-column-grid" %}
  {% section %}
  [**Code execution**](/docs/code-execution)

  {% badge type="supported" /%}

  {% /section %}

  {% section %}
  [**Live API**](/docs/live-api)

  {% badge type="not-supported" /%}

  {% /section %}

  {% section %}
  [**Thinking**](/docs/thinking)

  {% badge label=Supported (low, medium, high, xhigh) type="supported" /%}

  {% /section %}

    {% /section %}

{% /table %}
