/**
 * Schema 版本记录仓库。
 */

import type { SchemaVersionRecord } from "../migrations";
import { BaseRepository } from "./base-repository";

export class SchemaVersionsRepository extends BaseRepository<SchemaVersionRecord> {
  constructor() {
    super("schemaVersions");
  }

  async getGlobal(): Promise<SchemaVersionRecord | undefined> {
    return this.get("global");
  }
}

export const schemaVersionsRepository = new SchemaVersionsRepository();
