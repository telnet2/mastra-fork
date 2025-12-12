/**
 * Attempt to repair common JSON syntax errors from LLM output
 */
export function tryRepairJson(input: string): Record<string, unknown> | null {
  // First, try parsing as-is
  try {
    return JSON.parse(input);
  } catch {
    // Continue to repair attempts
  }

  let repaired = input.trim();

  // Fix 1: Add missing quotes around property names
  // {command:"value"} -> {"command":"value"}
  repaired = repaired.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, '$1"$2":');

  // Fix 2: Replace single quotes with double quotes (but not inside strings)
  // {'key':'value'} -> {"key":"value"}
  repaired = repaired.replace(/'/g, '"');

  // Fix 3: Remove trailing commas before } or ]
  // {"a":1,} -> {"a":1}
  repaired = repaired.replace(/,(\s*[}\]])/g, '$1');

  // Fix 4: Fix missing quote before property name after comma
  // {"a":"b",c":"d"} -> {"a":"b","c":"d"}
  repaired = repaired.replace(/,([a-zA-Z_][a-zA-Z0-9_]*)"/g, ',"$1"');

  // Fix 5: Fix missing opening quote for string values
  // {"key":value"} -> {"key":"value"}
  // But be careful not to break numbers, booleans, null, arrays, objects
  repaired = repaired.replace(/:([a-zA-Z][^",}\]]*)"(\s*[,}\]])/g, ':"$1"$2');

  try {
    return JSON.parse(repaired);
  } catch {
    // Try more aggressive repairs
  }

  // Fix 6: Try to extract and rebuild if structure is partially valid
  try {
    // Match key-value pairs more loosely
    const pairs: [string, unknown][] = [];
    const pairRegex =
      /"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*:\s*("(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\{[^}]*\}|\[[^\]]*\])/g;

    let match;
    while ((match = pairRegex.exec(repaired)) !== null) {
      const key = match[1];
      let value: unknown = match[2];

      // Parse the value
      if (typeof value === 'string') {
        if (value.startsWith('"')) {
          value = JSON.parse(value);
        } else if (value === 'true') {
          value = true;
        } else if (value === 'false') {
          value = false;
        } else if (value === 'null') {
          value = null;
        } else if (value.startsWith('{') || value.startsWith('[')) {
          try {
            value = JSON.parse(value);
          } catch {
            // Keep as string
          }
        } else {
          // Try as number
          const num = Number(value);
          if (!isNaN(num)) {
            value = num;
          }
        }
      }

      if (key) {
        pairs.push([key, value]);
      }
    }

    if (pairs.length > 0) {
      return Object.fromEntries(pairs);
    }
  } catch {
    // Extraction failed
  }

  return null;
}

/**
 * Parse JSON with automatic repair for common LLM errors
 */
export function parseJsonWithRepair(input: string): {
  parsed: Record<string, unknown> | null;
  repaired: boolean;
  error?: string;
} {
  // Try normal parse first
  try {
    return {
      parsed: JSON.parse(input),
      repaired: false,
    };
  } catch (error) {
    // Try repair
    const repaired = tryRepairJson(input);
    if (repaired) {
      return {
        parsed: repaired,
        repaired: true,
      };
    }

    return {
      parsed: null,
      repaired: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
