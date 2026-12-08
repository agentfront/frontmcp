---
name: create-agent-llm-config
description: Reference for supported LLM provider configurations including Anthropic and OpenAI
---

# Agent LLM Configuration Reference

## Supported Providers

### Anthropic

```typescript
llm: {
  provider: 'anthropic', // Any supported provider — 'anthropic', 'openai', etc.
  model: 'claude-sonnet-4-20250514', // Any supported model for the chosen provider
  apiKey: { env: 'ANTHROPIC_API_KEY' },
  maxTokens: 4096,
}
```

### OpenAI

```typescript
llm: {
  provider: 'openai',
  model: 'gpt-4o', // Any supported model for the chosen provider
  apiKey: { env: 'OPENAI_API_KEY' },
  maxTokens: 4096,
}
```

### Anthropic models that think

Models that think return `thinking` blocks with a reply that calls tools, and the API needs them back, unchanged, with the tool results; they also refuse `temperature`. The Anthropic adapter keeps the blocks and sends them back, and resends a request refused because of `temperature` without it (`keepThinking`, on by default, BC2-049). `keepThinking: false` drops the blocks and lets a refused `temperature` fail the request, as 1.x did:

```typescript
llm: {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  apiKey: { env: 'ANTHROPIC_API_KEY' },
  keepThinking: false, // the 1.x behaviour; leave it out to keep the blocks
}
```

`new AnthropicAdapter({ ..., keepThinking: false })` takes it too.

## Retries

The built-in adapters retry a failed request up to `maxRetries` times (default 3), with exponential backoff capped at 10 seconds. They don't retry an error that another attempt can't fix: a missing provider package (`missing_dependency`), a rejected key (`authentication`), an unknown model (`model_not_found`), a prompt over the context window (`context_length_exceeded`), an invalid configuration (`invalid_config`), and any other 4xx except 408, 409 and 429. A server error (5xx) is always retried, whatever its message says, and so is a rate limit (429).

## API Key Sources

```typescript
// From environment variable (recommended)
apiKey: {
  env: 'ANTHROPIC_API_KEY';
}

// Direct string (not recommended for production)
apiKey: 'sk-...';
```

## Common Models

| Provider  | Model                      | Use Case             |
| --------- | -------------------------- | -------------------- |
| Anthropic | `claude-sonnet-4-20250514` | Fast, capable        |
| Anthropic | `claude-opus-4-20250514`   | Most capable         |
| OpenAI    | `gpt-4o`                   | General purpose      |
| OpenAI    | `gpt-4o-mini`              | Fast, cost-effective |

## Examples

| Example                                                                       | Level | Description                                                                |
| ----------------------------------------------------------------------------- | ----- | -------------------------------------------------------------------------- |
| [`anthropic-config`](../examples/create-agent-llm-config/anthropic-config.md) | Basic | Configuring an agent with the Anthropic provider and common model options. |
| [`openai-config`](../examples/create-agent-llm-config/openai-config.md)       | Basic | Configuring an agent with the OpenAI provider and different model options. |

> See all examples in [`examples/create-agent-llm-config/`](../examples/create-agent-llm-config/)
