import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261228163338_execution_claim_start",
  statements: [`ALTER TABLE \`session_v2\` ADD \`claim_started_seq\` integer;`],
}

export default migration
