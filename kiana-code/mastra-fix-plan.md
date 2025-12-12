# Mastra Enhancement Plan

## Part 1: Tool Call JSON Validation Guard

### Problem

Some LLM providers (e.g., ARK) occasionally generate malformed JSON for tool call arguments:

```
{"command":"git diff HEAD",description":"Check changes"}  // Missing quote before "description"
```

Currently, Mastra silently sets `args` to `undefined` and continues, causing tool execution to fail or behave unexpectedly.

### Proposed Solution

Add a JSON validation guard that:

1. Attempts to parse the tool call JSON
2. If parsing fails, try to repair common JSON errors
3. If repair fails, return an error to the LLM asking it to fix the tool call

### Files to Modify

#### 1. `packages/core/src/stream/aisdk/v5/transform.ts`

**Location:** Lines 132-145 (tool-call case)

**Current:**

```typescript
case 'tool-call': {
  let toolCallInput: Record<string, any> | undefined = undefined;

  if (value.input) {
    try {
      toolCallInput = JSON.parse(value.input);
    } catch (error) {
      console.error('Error converting tool call input to JSON');
      console.error('  Tool:', value.toolName);
      console.error('  Raw input:', JSON.stringify(value.input));
      console.error('  Error:', error instanceof Error ? error.message : String(error));
      toolCallInput = undefined;
    }
  }
  // ... returns tool-call chunk
}
```

**Proposed:**

```typescript
case 'tool-call': {
  let toolCallInput: Record<string, any> | undefined = undefined;
  let jsonError: string | undefined = undefined;

  if (value.input) {
    try {
      toolCallInput = JSON.parse(value.input);
    } catch (error) {
      // Try to repair common JSON errors
      const repaired = tryRepairJson(value.input);
      if (repaired) {
        toolCallInput = repaired;
      } else {
        console.error('Error converting tool call input to JSON');
        console.error('  Tool:', value.toolName);
        console.error('  Raw input:', JSON.stringify(value.input));
        jsonError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  // If JSON parsing failed and couldn't be repaired, mark as error
  if (jsonError) {
    return {
      type: 'tool-call-error',
      runId: ctx.runId,
      from: ChunkFrom.AGENT,
      payload: {
        toolCallId: value.toolCallId,
        toolName: value.toolName,
        rawInput: value.input,
        error: `Invalid JSON in tool call arguments: ${jsonError}. Please retry with valid JSON.`,
      },
    };
  }
  // ... normal tool-call chunk
}
```

#### 2. Add JSON Repair Utility

**New file:** `packages/core/src/utils/json-repair.ts`

```typescript
/**
 * Attempt to repair common JSON syntax errors from LLM output
 */
export function tryRepairJson(input: string): Record<string, any> | null {
  try {
    // First, try parsing as-is
    return JSON.parse(input);
  } catch {
    // Try common repairs
  }

  let repaired = input;

  try {
    // Fix 1: Add missing quotes around property names
    // {command:"value"} -> {"command":"value"}
    repaired = repaired.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, '$1"$2":');

    // Fix 2: Fix missing opening quote before value
    // "key":value" -> "key":"value"
    repaired = repaired.replace(/:([^"{[\s])([^,}\]]*)/g, ':"$1$2');

    // Fix 3: Remove trailing commas
    repaired = repaired.replace(/,(\s*[}\]])/g, '$1');

    return JSON.parse(repaired);
  } catch {
    // Repair failed
    return null;
  }
}
```

#### 3. Handle `tool-call-error` in the Loop

**File:** `packages/core/src/loop/workflows/agentic-execution/llm-execution-step.ts`

Add handling for `tool-call-error` chunks to send an error message back to the LLM:

```typescript
case 'tool-call-error': {
  // Add a tool result with the error, prompting LLM to retry
  messageList.add.response.toolResult({
    toolCallId: chunk.payload.toolCallId,
    toolName: chunk.payload.toolName,
    result: {
      error: chunk.payload.error,
      rawInput: chunk.payload.rawInput,
      suggestion: 'Please call the tool again with properly formatted JSON arguments.',
    },
    isError: true,
  });
  break;
}
```

#### 4. Add New Chunk Type

**File:** `packages/core/src/stream/types.ts`

Add the new chunk type:

```typescript
| {
    type: 'tool-call-error';
    runId: string;
    from: ChunkFrom;
    payload: {
      toolCallId: string;
      toolName: string;
      rawInput: string;
      error: string;
    };
  }
```

### Common JSON Errors to Repair

| Error                   | Example          | Fix                |
| ----------------------- | ---------------- | ------------------ |
| Unquoted property names | `{command:"ls"}` | `{"command":"ls"}` |
| Missing opening quote   | `"key":value"`   | `"key":"value"`    |
| Trailing comma          | `{"a":1,}`       | `{"a":1}`          |
| Single quotes           | `{'key':'val'}`  | `{"key":"val"}`    |

### Estimated Effort

| Task                    | Time   |
| ----------------------- | ------ |
| JSON repair utility     | 15 min |
| Transform layer changes | 10 min |
| New chunk type          | 5 min  |
| Loop handling           | 15 min |
| Tests                   | 20 min |

**Total: ~1 hour**

---

# Part 2: Retry Configuration Enhancement

## Problem

Mastra's built-in retry (via `p-retry`) only configures `retries` count, using defaults for timing:

- Initial delay: 1 second (too short for TPM rate limits)
- No jitter/randomization (thundering herd problem)

When hitting TPM (Tokens Per Minute) rate limits, the short retry delays cause repeated failures.

## Proposed Solution

Add configurable retry timing options to Mastra's API, allowing users to set:

- `retryMinTimeout` - Initial delay before first retry (default: 1000ms)
- `retryMaxTimeout` - Maximum delay between retries (default: 30000ms)
- `retryFactor` - Exponential backoff multiplier (default: 2)
- `retryRandomize` - Add jitter to avoid thundering herd (default: true)

## Files to Modify

### 1. `packages/core/src/stream/aisdk/v5/execute.ts`

**Location:** Lines 154-163

**Current:**

```typescript
{
  retries: modelSettings?.maxRetries ?? 2,
  signal: abortSignal,
  shouldRetry(context) {
    if (APICallError.isInstance(context.error)) {
      return context.error.isRetryable;
    }
    return true;
  },
}
```

**Proposed:**

```typescript
{
  retries: modelSettings?.maxRetries ?? 2,
  minTimeout: modelSettings?.retryMinTimeout ?? 1000,
  maxTimeout: modelSettings?.retryMaxTimeout ?? 30000,
  factor: modelSettings?.retryFactor ?? 2,
  randomize: modelSettings?.retryRandomize ?? true,
  signal: abortSignal,
  shouldRetry(context) {
    if (APICallError.isInstance(context.error)) {
      return context.error.isRetryable;
    }
    return true;
  },
}
```

**Also update line 129** to include new settings in the filter:

```typescript
const filteredModelSettings = omit(modelSettings || {}, [
  'maxRetries',
  'retryMinTimeout',
  'retryMaxTimeout',
  'retryFactor',
  'retryRandomize',
  'headers',
]);
```

### 2. `packages/core/src/loop/types.ts`

**Location:** After line 86 (`modelSettings` definition)

Add a new type for retry options:

```typescript
export type RetryOptions = {
  /** Maximum number of retries (default: 2) */
  maxRetries?: number;
  /** Initial delay in ms before first retry (default: 1000) */
  retryMinTimeout?: number;
  /** Maximum delay in ms between retries (default: 30000) */
  retryMaxTimeout?: number;
  /** Exponential backoff multiplier (default: 2) */
  retryFactor?: number;
  /** Add randomization/jitter to delays (default: true) */
  retryRandomize?: boolean;
};
```

Update `modelSettings` type to include retry options:

```typescript
modelSettings?: Omit<CallSettings, 'abortSignal'> & RetryOptions;
```

### 3. `packages/core/src/agent/types.ts`

**Location:** In `AgentConfig` interface (around line 150)

Add retry configuration options:

```typescript
/**
 * Maximum number of retries for model calls in case of failure.
 * @defaultValue 2
 */
maxRetries?: number;

/**
 * Initial delay in milliseconds before first retry.
 * @defaultValue 1000
 */
retryMinTimeout?: number;

/**
 * Maximum delay in milliseconds between retries.
 * @defaultValue 30000
 */
retryMaxTimeout?: number;

/**
 * Exponential backoff multiplier for retry delays.
 * @defaultValue 2
 */
retryFactor?: number;

/**
 * Whether to add randomization (jitter) to retry delays.
 * @defaultValue true
 */
retryRandomize?: boolean;
```

### 4. `packages/core/src/agent/agent.ts`

**Location:** Where `maxRetries` is passed to model settings (around line 2350 and 2394)

Pass all retry options through:

```typescript
{
  maxRetries: this.maxRetries ?? 0,
  retryMinTimeout: this.retryMinTimeout,
  retryMaxTimeout: this.retryMaxTimeout,
  retryFactor: this.retryFactor,
  retryRandomize: this.retryRandomize,
}
```

Also add instance properties in the Agent class constructor to store these values.

## Usage Example

After implementation, users can configure retry behavior:

```typescript
const agent = new Agent({
  id: 'my-agent',
  model: 'anthropic/claude-sonnet-4-20250514',
  maxRetries: 5,
  retryMinTimeout: 2000, // Start with 2 second delay
  retryMaxTimeout: 60000, // Max 1 minute between retries
  retryFactor: 2, // Double delay each attempt
  retryRandomize: true, // Add jitter
  // ...
});
```

## Retry Delay Calculation

With `p-retry`, delays are calculated as:

```
delay = min(random * minTimeout * pow(factor, attempt), maxTimeout)
```

Example with proposed defaults (`minTimeout=2000`, `factor=2`, `randomize=true`):

- Attempt 1: ~2s (with jitter: 1-2s)
- Attempt 2: ~4s (with jitter: 2-4s)
- Attempt 3: ~8s (with jitter: 4-8s)
- Attempt 4: ~16s (with jitter: 8-16s)
- Attempt 5: ~30s (capped at maxTimeout)

## Estimated Effort

| File             | Changes                | Time   |
| ---------------- | ---------------------- | ------ |
| `execute.ts`     | Add p-retry options    | 5 min  |
| `loop/types.ts`  | Add RetryOptions type  | 5 min  |
| `agent/types.ts` | Add config options     | 5 min  |
| `agent/agent.ts` | Store and pass options | 10 min |
| Tests            | Add/update tests       | 15 min |

**Total: ~40 minutes**

## Alternative: Expose `onRetry` Callback

Additionally, consider exposing `p-retry`'s `onFailedAttempt` callback so users can log/handle retry attempts:

```typescript
onRetryAttempt?: (error: Error, attemptNumber: number) => void;
```

This would be passed to `p-retry` as:

```typescript
{
  onFailedAttempt: (error) => {
    modelSettings?.onRetryAttempt?.(error, error.attemptNumber);
  },
}
```
