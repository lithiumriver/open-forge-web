import { NextResponse } from "next/server";

// Health/status endpoint. Uses the Node.js runtime (not Edge) because the app is
// deployed to a long-lived container host and shares the same runtime as the
// SSE streaming routes added by later features.
export const runtime = "nodejs";

// Always evaluate at request time; never statically cache the health response.
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({
    status: "ok",
    service: "forge-web",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
}
