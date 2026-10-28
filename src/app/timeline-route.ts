import type { RouteLocationNormalizedLoaded } from "vue-router";
import { mainTimelineId } from "@/db/repositories/timelines-repository";

/** Resolve an adventure URL to an explicit timeline, defaulting to its main line. */
export function routeTimeline(route: RouteLocationNormalizedLoaded, worldId: string): string {
  return typeof route.query.timeline === "string" && route.query.timeline ? route.query.timeline : mainTimelineId(worldId);
}
