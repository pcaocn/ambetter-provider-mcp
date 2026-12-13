/** MCP tool result helpers. Errors never leak stack traces to callers. */

export function jsonResult(data: unknown): {
  content: { type: "text"; text: string }[];
} {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

export function errorResult(err: unknown): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

export async function handle<T>(fn: () => Promise<T>): Promise<ReturnType<typeof jsonResult> | ReturnType<typeof errorResult>> {
  try {
    return jsonResult(await fn());
  } catch (err) {
    return errorResult(err);
  }
}
