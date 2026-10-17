<script setup lang="ts">
import { FlaskConical } from "@lucide/vue";
</script>

<template>
  <div class="alchemy-trace">
    <p class="hint"><FlaskConical :size="14" /> 炼金扩展包：事件 <code>PLUGIN:ELIXIR_BREWED</code> 归约为角色状态效果。</p>
    <p class="hint">调试信息由插件在启用时注册，停用后自动移除。</p>
  </div>
</template>

<style scoped>
.alchemy-trace code {
  font-family: var(--font-mono);
  color: var(--accent);
}
</style>
