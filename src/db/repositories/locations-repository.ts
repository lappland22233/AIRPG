/**
 * 地点运行时状态仓库。
 */

import type { LocationRuntime } from "@/types";
import { TimelineScopedRepository } from "./timeline-scoped-repository";

export class LocationsRepository extends TimelineScopedRepository<LocationRuntime> {
  constructor() {
    super("locations");
  }
}

export const locationsRepository = new LocationsRepository();
