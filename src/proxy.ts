import { clientLimit } from "@/lib/request-limits";
import type { NextRequest } from "next/server";

/**
 * One client past its allowance gets 429 here, before any page or route runs.
 * No matcher: `clientLimit` alone decides which paths are counted.
 */
export function proxy(request: NextRequest) {
  return clientLimit(request.nextUrl.pathname, request.headers) ?? undefined;
}
