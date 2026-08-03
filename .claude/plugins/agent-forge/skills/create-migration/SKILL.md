---
name: create-migration
description: >
  Use when a domain agent needs to add or change a Postgres table (users, projects, artifacts,
  usage, audit, or new ones) — authors a migration with the shared tooling that project-architect
  set up, keeping schema ownership with the domain agent.
---

# Skill: Create a Database Migration

Author a Postgres migration for a domain table using the migration tooling `project-architect` established, so each domain agent owns its own schema without colliding on a shared file.

---

## Process

### Step 1: Confirm ownership and tooling

Confirm the table belongs to your domain (`projects`/`artifacts`/`audit` → projects-persistence; `users`/`usage` → auth-admin; others by agreement) and that the migration tooling from `project-architect` (Prisma or equivalent) is available. Do not edit another domain's tables.

### Step 2: Define the change

Describe the schema change: new table, new column, index, or constraint. Include:
- Table/column names (snake_case), types, nullability, defaults
- Foreign keys (e.g. `projects.user_id → users.id`) and indexes
- For versioned artifacts, a version column and ordering

### Step 3: Author the migration

Generate a new, forward-only migration through the shared tooling. Keep each migration focused on one logical change.

```sql
-- example: projects table (owned by projects-persistence-engineer)
CREATE TABLE projects (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id),
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'draft',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_projects_user_id ON projects(user_id);
```

### Step 4: Apply and verify

Run the migration against a clean database in CI to confirm it applies, then run the domain's tests. Never rewrite an already-applied migration — add a new one to change course.

---

## Reference

See [Product Vision](../../../../docs/product-vision.md) Section 6.1 (tech stack) and the relevant feature document for the fields your table must support (e.g. [Projects & State](../../../../docs/features/projects-state.md), [Access & Admin](../../../../docs/features/access-admin.md)).
