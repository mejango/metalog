import { clientLimit } from "@/lib/request-limits";
import type { NextRequest } from "next/server";

/** One client past its allowance gets 429 here, before any page or route runs. */
export function proxy(request: NextRequest) {
  return clientLimit(request.nextUrl.pathname, request.headers) ?? undefined;
}

export const config = {
  // Skip Next internals and dot-containing paths (static assets, favicon,
  // robots.txt, sitemap.xml).
  matcher: ["/((?!_next/|.*\\..*).*)"],
};
