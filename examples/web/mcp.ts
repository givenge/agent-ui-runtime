import { readFile } from 'node:fs/promises';
import { createRuntimeMcpServer } from '@agent-ui-runtime/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { connectAgent } from './bridge/agent.js';

const path = process.argv[2];
if (!path) throw new Error('Usage: pnpm mcp <operator.json or reader.json path>');
const credentials: unknown = JSON.parse(await readFile(path, 'utf8'));
if (!credentials || typeof credentials !== 'object' || !('url' in credentials) || !('token' in credentials)
  || typeof credentials.url !== 'string' || typeof credentials.token !== 'string') throw new Error('Invalid credentials file.');
const binding = await connectAgent({ url: credentials.url, token: credentials.token });
const server = createRuntimeMcpServer(binding);
await server.connect(new StdioServerTransport());
const close = () => { void Promise.all([binding.close(), server.close()]).then(() => process.exit(0)); };
process.once('SIGINT', close);
process.once('SIGTERM', close);
process.stdin.once('end', close);
