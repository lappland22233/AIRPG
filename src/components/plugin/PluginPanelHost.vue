<script setup lang="ts">
import { computed } from "vue";
import { listUiPanels, getPluginComponent } from "@/modules/plugin/ui-registry";
import type { UiPanelDefinition } from "@/types";

const props = defineProps<{ location: UiPanelDefinition["location"]; revision?: number }>();

// revision 变化时重新计算（插件启用/停用后由父组件触发）
const panels = computed(() => {
  void props.revision;
  return listUiPanels(props.location).map((panel) => ({ panel, component: getPluginComponent(panel.componentKey) }));
});
</script>

<template>
  <div class="plugin-panels">
    <template v-for="item in panels" :key="item.panel.id">
      <component :is="item.component" v-if="item.component" />
    </template>
  </div>
</template>

<style scoped>
.plugin-panels {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
</style>
