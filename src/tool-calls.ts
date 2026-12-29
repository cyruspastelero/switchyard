// Used by both live queries and the retention rollup. Older clients can send custom event names.
// Keep in sync with isToolCall in dashboard/core.js.
export const TOOL_CALL_SQL = `tool_name IS NOT NULL AND tool_name != ''
  AND lower(replace(event_type, '_', '')) NOT IN ('posttooluse', 'posttoolusefailure', 'permissionrequest')`;

/** Current hooks use PascalCase. Older hooks use lower snake case. */
export function isTurnEnd(event: string): boolean {
  const type = event.toLowerCase().replaceAll('_', '');
  return type === 'stop' || type === 'subagentstop';
}
