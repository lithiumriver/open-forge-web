// Auth.js v5 catch-all route handler (Access & Admin, ADMIN-FR-01).
// Re-exports the Node-runtime handlers; this endpoint is public (see
// lib/auth-access.ts) so the sign-in / callback flow can complete.
import { handlers } from "@/lib/auth";

export const runtime = "nodejs";

export const { GET, POST } = handlers;
