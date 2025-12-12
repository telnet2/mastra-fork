import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

const DESCRIPTION_WRITE = `Use this tool to create and manage a structured task list for your current coding session. This helps you track progress, organize complex tasks, and demonstrate thoroughness to the user.
It also helps the user understand the progress of the task and overall progress of their requests.

## When to Use This Tool
Use this tool proactively in these scenarios:

1. Complex multi-step tasks - When a task requires 3 or more distinct steps or actions
2. Non-trivial and complex tasks - Tasks that require careful planning or multiple operations
3. User explicitly requests todo list - When the user directly asks you to use the todo list
4. User provides multiple tasks - When users provide a list of things to be done (numbered or comma-separated)
5. After receiving new instructions - Immediately capture user requirements as todos
6. After completing a task - Mark it complete and add any new follow-up tasks
7. When you start working on a new task, mark the todo as in_progress. Ideally you should only have one todo as in_progress at a time.

## When NOT to Use This Tool

Skip using this tool when:
1. There is only a single, straightforward task
2. The task is trivial and tracking it provides no organizational benefit
3. The task can be completed in less than 3 trivial steps
4. The task is purely conversational or informational

## Task States

- pending: Task not yet started
- in_progress: Currently working on (limit to ONE task at a time)
- completed: Task finished successfully
- cancelled: Task no longer needed

## Task Management

- Update task status in real-time as you work
- Mark tasks complete IMMEDIATELY after finishing (don't batch completions)
- Only have ONE task in_progress at any time
- Complete current tasks before starting new ones`;

const DESCRIPTION_READ = 'Use this tool to read your current todo list and check task progress.';

/**
 * Todo item schema
 */
export const TodoItemSchema = z.object({
  id: z.string().describe('Unique identifier for the todo item'),
  content: z.string().describe('Brief description of the task'),
  status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']).describe('Current status of the task'),
  priority: z.enum(['high', 'medium', 'low']).default('medium').describe('Priority level of the task'),
});

export type TodoItem = z.infer<typeof TodoItemSchema>;

/**
 * In-memory todo storage per context
 * In a real application, this could be persisted to a file or database
 */
const todoStorage = new Map<string, TodoItem[]>();

/**
 * Get the context key for todo storage
 */
function getContextKey(context?: unknown): string {
  if (context && typeof context === 'object' && 'sessionId' in context) {
    return String((context as { sessionId?: string }).sessionId ?? 'default');
  }
  return 'default';
}

/**
 * Todo write tool - creates and manages todo lists
 */
export function todoWriteTool(options: { cwd: string }) {
  return createTool({
    id: 'todoWrite',
    description: DESCRIPTION_WRITE,
    inputSchema: z.object({
      todos: z.array(TodoItemSchema).describe('The updated todo list'),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      message: z.string(),
      pendingCount: z.number(),
      todos: z.array(TodoItemSchema),
    }),
    execute: async (params, context) => {
      const key = getContextKey(context);
      todoStorage.set(key, params.todos);

      const pendingCount = params.todos.filter(t => t.status !== 'completed' && t.status !== 'cancelled').length;

      return {
        success: true,
        message: `Updated todo list: ${pendingCount} tasks remaining`,
        pendingCount,
        todos: params.todos,
      };
    },
  });
}

/**
 * Todo read tool - reads the current todo list
 */
export function todoReadTool(options: { cwd: string }) {
  return createTool({
    id: 'todoRead',
    description: DESCRIPTION_READ,
    inputSchema: z.object({}),
    outputSchema: z.object({
      pendingCount: z.number(),
      todos: z.array(TodoItemSchema),
    }),
    execute: async (_params, context) => {
      const key = getContextKey(context);
      const todos = todoStorage.get(key) ?? [];

      const pendingCount = todos.filter(t => t.status !== 'completed' && t.status !== 'cancelled').length;

      return {
        pendingCount,
        todos,
      };
    },
  });
}

/**
 * Clear todos for a context (useful for testing)
 */
export function clearTodos(sessionId?: string): void {
  const key = sessionId ?? 'default';
  todoStorage.delete(key);
}

/**
 * Get all todos for a context (useful for external access)
 */
export function getTodos(sessionId?: string): TodoItem[] {
  const key = sessionId ?? 'default';
  return todoStorage.get(key) ?? [];
}
