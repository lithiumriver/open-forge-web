# Feature: Access & Admin

## Traceability

| Feature ID | Original PRD ID | Description |
|-----------|----------------|-------------|
| ADMIN-US-01 | US-08 | Sign users in with company Microsoft Entra ID SSO |
| ADMIN-US-02 | US-09 | See per-user token usage and set limits |
| ADMIN-FR-01 | AD-01 | Authenticate via Microsoft Entra ID SSO / OIDC |
| ADMIN-FR-02 | AD-02 | Meter token usage per user against the company key |
| ADMIN-FR-03 | AD-03 | Enforce per-user usage limits / rate caps |

**Product Vision:** [docs/product-vision.md](../product-vision.md)
**Original PRD:** [docs/PRD.md](../PRD.md)

---

## 1. Feature Overview

**Feature Name:** Access & Admin

**ID Prefix:** ADMIN

**Summary:** Gates the app to authenticated users via selectable SSO (Google / Microsoft Entra ID / GitHub / generic OIDC) with an email-domain allow-list, and gives admins visibility and control over usage on the shared Anthropic key — per-user token metering and enforceable limits/rate caps.

**Dependencies:** Foundation

**Priority:** Must (SSO) / Should (usage metering & limits)

---

## 2. User Stories

| ID | As a... | I want to... | So that... | Priority |
|----|---------|-------------|-----------|----------|
| ADMIN-US-01 | Admin | sign users in with company Microsoft Entra ID SSO | access is controlled centrally | Must |
| ADMIN-US-02 | Admin | see per-user token usage and set limits | cost stays bounded on one API key | Should |

---

## 3. Functional Requirements

| ID | Requirement | Priority |
|----|-------------|----------|
| ADMIN-FR-01 | Authenticate via Microsoft Entra ID SSO / OIDC (NextAuth/Auth.js), server-side sessions | Must |
| ADMIN-FR-02 | Meter token usage per user against the company Anthropic key (record input/output tokens per request) | Should |
| ADMIN-FR-03 | Enforce per-user usage limits / rate caps (admin-configurable) | Should |

---

## 4. UI / Interaction Design

- **Sign-in** — a screen with one button per configured SSO provider; unauthenticated users are redirected here.
- **Admin dashboard** — user list with per-user token usage (period-to-date) and controls to set a limit/cap per user. Clear indication when a user is at/over their limit.

---

## 5. Implementation Tasks

### Phase 1: Auth
- [ ] Integrate NextAuth (Auth.js) with Microsoft Entra ID / OIDC provider
- [ ] Server-side session handling; protect all routes/API behind auth
- [ ] Map SSO identity to a `users` row

### Phase 2: Usage metering
- [ ] Record per-request token usage (from Anthropic `usage`) into the `usage` table, keyed by user
- [ ] `lib/usage` aggregation helpers (period-to-date per user)

### Phase 3: Limits
- [ ] Admin-configurable per-user limits/caps (stored per user)
- [ ] Enforce at request time (block or degrade when over limit); surface a clear message
- [ ] Admin dashboard UI (usage + limit controls)

---

## 6. Testing Strategy

| Level | Scope | Approach |
|-------|-------|----------|
| Unit Tests | Usage aggregation, limit enforcement logic | Vitest/Jest |
| Integration Tests | Auth gate blocks unauthenticated access; usage rows written per request; over-limit request is refused | Mock SSO + Anthropic |

Key test scenarios:
1. Unauthenticated request to any project/API route is redirected/rejected.
2. A completed Anthropic call writes a usage row with correct token counts for the acting user.
3. A user at their configured limit is blocked (or degraded) with a clear message.

---

## 7. Acceptance Criteria

1. Only company SSO users can reach the app; sessions are server-side.
2. Each Anthropic call attributes token usage to the acting user in the `usage` table.
3. An admin can view per-user usage and set a per-user limit; exceeding it is enforced.

---

## 8. Open Questions

| # | Question | Default Assumption |
|---|----------|--------------------|
| 1 | Exact usage-limit policy (tokens/day, per-month, rate)? | Admin-configurable; sensible default TBD (Vision §16 Q3) |
| 2 | Is there an "admin" role distinct from regular users? | Yes — a boolean/role on `users`; only admins see the dashboard |
| 3 | Over-limit behavior: hard block or soft warn? | Hard block on new AI calls, with a clear message; revisit |
