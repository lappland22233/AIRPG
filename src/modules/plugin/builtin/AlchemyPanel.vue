<script setup lang="ts">
import { onMounted, ref } from "vue";
import { FlaskConical } from "@lucide/vue";

const note = ref("尚未调配药剂");

onMounted(() => {
  note.value = "炼金扩展包已启用";
});
</script>

<template>
  <section class="alchemy panel">
    <h3><FlaskConical :size="16" /> 炼金台</h3>
    <p class="hint">{{ note }}</p>
    <p class="hint">行动「调配药剂」会消耗金币并获得临时增益状态（由插件事件归约）。</p>
  </section>
</template>

<style scoped>
.alchemy {
  padding: var(--space-4);
}

.alchemy h3 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-base);
  margin-bottom: var(--space-2);
}
</style>
