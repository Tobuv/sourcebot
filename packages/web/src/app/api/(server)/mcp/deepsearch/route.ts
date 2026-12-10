import { createMcpRouteHandlers } from '@/features/mcp/routeHandlers';

const handlers = createMcpRouteHandlers('deepsearch');

// eslint-disable-next-line authz/require-auth-wrapper -- delegates to createMcpRouteHandlers, which calls withOptionalAuth
export const POST = handlers.POST;
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to createMcpRouteHandlers, which calls withOptionalAuth
export const DELETE = handlers.DELETE;
// eslint-disable-next-line authz/require-auth-wrapper -- MCP spec mandates 405 for GET when SSE stream is unsupported; no user data
export const GET = handlers.GET;
