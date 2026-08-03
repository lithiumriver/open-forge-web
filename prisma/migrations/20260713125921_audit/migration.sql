-- CreateEnum
CREATE TYPE "audit_action" AS ENUM ('project_created', 'project_deleted', 'status_changed', 'artifact_saved', 'artifact_approved', 'export_downloaded', 'build_action_approved', 'build_action_denied');

-- CreateTable
CREATE TABLE "audit" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "action" "audit_action" NOT NULL,
    "details" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_project_id_created_at_idx" ON "audit"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_user_id_idx" ON "audit"("user_id");

-- CreateIndex
CREATE INDEX "audit_created_at_idx" ON "audit"("created_at");

-- AddForeignKey
ALTER TABLE "audit" ADD CONSTRAINT "audit_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit" ADD CONSTRAINT "audit_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
