import { scheduleTools } from './schedule.js';
import type { ToolDefinition } from '../registry.js';
import { readTools } from './chats.js';
import { fileTools } from './files.js';
import { sendTools } from './send.js';
import { lookupTools } from './lookup.js';

export const allTools: ToolDefinition[] = [...readTools, ...fileTools, ...sendTools, ...scheduleTools, ...lookupTools] as ToolDefinition[];
